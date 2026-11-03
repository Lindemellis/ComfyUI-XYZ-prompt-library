// views/DetailView.js — T14 scope: 2-pane detail page with zoom + pan
// (left) and read-only metadata + copy + download + nav (right).
//
// Contract per TASKS T14 / SPEC FR-16..19:
//   * Left pane: original image served by backend-injected `raw_url`
//     (SPEC §4 #39 — NEVER hand-crafted). Zoom: Fit / 1:1 / + / −,
//     pointer-drag pan, and wheel on the canvas (WHEEL_ZOOM_STEP). Prev/Next
//     also on ArrowLeft / ArrowRight when focus is not in an input.
//   * Previous / Next buttons call GET /image/{id}/neighbors with the
//     current FilterSpec + SortSpec so the traversal stays inside the
//     same result set (SPEC FR-16 wording "within the current
//     folder + filter + sort set"). Filter/sort come from the shared
//     store (stores/filters.js) — the same source MainView uses, which
//     is itself URL-mirrored per FR-4, so a direct #/image/:id link
//     still gives consistent neighbors.
//   * Wrap at ends is done FRONTEND-SIDE per TASKS T14: when
//     neighbors.prev_id === null we fetch GET /images with the sort
//     direction reversed + limit=1 to obtain the "last" element; when
//     neighbors.next_id === null we fetch GET /images with limit=1 to
//     obtain the "first" element. The extra round-trip only fires on
//     boundary clicks, so it's strictly cheaper than pre-fetching.
//   * Right pane: read-only metadata per FR-17 + copy-to-clipboard
//     buttons for positive / negative prompt / seed (FR-17 explicit).
//   * Bottom actions (FR-19):
//       - Download image → <a href="/raw/{id}/download"> (browser
//         handles the attachment disposition; routes.py emits both
//         filename= and filename*= per §4 #43).
//       - Download workflow → <a href="/image/{id}/workflow.json">
//         disabled (pointer-events: none + aria-disabled) when the
//         record says has_workflow=false (SPEC §4 #23 DB authority).
//       - Back → returns to #/ (hash router). MainView restores scroll
//         position from sessionStorage (T14 contract: onOpenImage
//         saves, onMounted restores).
//       - Delete → T25 ``ConfirmModal`` + ``DELETE /image/{id}``.
//
// T22: Autocomplete tag edit + favorite PATCH + resync + WS (connection store).
//   * Move — T24 ; bulk delete — BulkBar (T25)
import {
  defineComponent, ref, computed, watch,
  onMounted, onBeforeUnmount, nextTick,
} from 'vue';
import * as api from '../api.js';
import { executeImageDownload } from '../stores/downloadHelper.js';
import { openKritaSend } from '../stores/kritaSend.js';
import { apiQueryObject, filterState } from '../stores/filters.js';
import { BASE_URL } from '../api.js';
import { Autocomplete } from '../components/Autocomplete.js';
import { ConfirmModal } from '../components/ConfirmModal.js';
import { IconButton } from '../components/IconButton.js';
import { subscribeGalleryEvent, subscribeReconcile, EV } from '../stores/connection.js';
import { videoPrefs, setVideoPref } from '../stores/gallerySettings.js';
import { vocabCacheClear } from '../stores/vocab.js';
import { vocabAutocompleteMatch, developerMode } from '../stores/gallerySettings.js';
import { PLV4Prompt } from '../components/PLV4Prompt.js';
import { MediaBrowser } from '../components/MediaBrowser.js';

const MIN_SCALE = 0.05;
const MAX_SCALE = 20;
const ZOOM_STEP = 1.25;
/** Slightly gentler than toolbar +/- so trackpad + mouse wheel feel usable. */
const WHEEL_ZOOM_STEP = 1.12;

const DETAIL_ASIDE_LS = 'xyz_gallery.detail_aside_width_px.v1';
const DETAIL_ASIDE_DEFAULT = 360;
const DETAIL_ASIDE_MIN = 260;
const DETAIL_ASIDE_MAX_ABS = 560;

function fmtBytesDv(n) {
  const x = Number(n) || 0;
  if (x < 1024) return `${x} B`;
  if (x < 1024 * 1024) return `${(x / 1024).toFixed(1)} KiB`;
  if (x < 1024 * 1024 * 1024) return `${(x / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(x / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/** Join general → character 1 → character 2 without doubled boundary commas. */
export function joinNovelAIPromptParts(parts) {
  let out = '';
  for (const raw of Array.isArray(parts) ? parts : []) {
    let part = raw == null ? '' : String(raw).trim();
    if (!part) continue;
    if (!out) {
      out = part;
      continue;
    }
    part = part.replace(/^,\s*/, '');
    out = out.trimEnd();
    out += out.endsWith(',') ? ' ' + part : ', ' + part;
  }
  return out;
}

export const DetailView = defineComponent({
  name: 'DetailView',
  components: { Autocomplete, ConfirmModal, IconButton, PLV4Prompt, MediaBrowser },
  props: { id: { type: Number, required: true } },
  setup(props) {
    const loading = ref(true);
    const error = ref(null);
    const record = ref(null);
    const rereadBusy = ref(false), rereadError = ref('');
    async function rereadMetadata() {
      const id = props.id; rereadBusy.value = true; rereadError.value = '';
      try {
        const value = await api.post('/image/' + id + '/reread', {});
        if (String(props.id) === String(id)) record.value = value;
      } catch (error) {
        if (String(props.id) === String(id)) rereadError.value = error.message || String(error);
      } finally { rereadBusy.value = false; }
    }

    const prevId = ref(null);
    const nextId = ref(null);
    const neighborsLoading = ref(false);

    // Zoom / pan state — scale ≥ MIN_SCALE, translation in CSS px.
    // We do NOT persist across images: each image load re-runs fit()
    // so a huge 4K image doesn't bleed its last zoom onto a tiny one.
    const scale = ref(1);
    const tx = ref(0);
    const ty = ref(0);
    const imgNatural = ref({ w: 0, h: 0 });

    const canvasRef = ref(null);
    const canvasSize = ref({ w: 0, h: 0 });

    const tagDraft = ref(/** @type {string[]} */([]));
    const tagInput = ref('');
    /** True while a tag PATCH is in flight (UI disable + serial queue). */
    const gallerySaving = ref(false);
    /** Serialize tag PATCHes so rapid add/remove never races. */
    let tagPersistTail = Promise.resolve();
    const favSaving = ref(false);
    const delModal = ref(false);
    const delBusy = ref(false);
    const delErr = ref('');
    let unsubEvent = null;
    let unsubRecon = null;

    const copiedKey = ref(null);
    let copyTimer = null;

    /** T37 — §11 V1.1-F12: "原文" (PNG/DB 存证) vs "归一化" (§8.8 词表管线). */
    const posView = ref(/** @type {'raw' | 'norm'} */('raw'));

    const nameEditing = ref(false);
    const nameEditDraft = ref('');
    const renameBusy = ref(false);
    const renameErr = ref('');
    /** @type {import('vue').Ref<{ id: number, path: string }[] | null>} */
    const folderTreeFlat = ref(null);
    const fnameInputRef = ref(/** @type {HTMLInputElement | null} */(null));

    function syncTagDraft() {
      const g = record.value && record.value.gallery;
      if (!g || !Array.isArray(g.tags)) {
        tagDraft.value = [];
      } else {
        tagDraft.value = g.tags.slice();
      }
      tagInput.value = '';
    }

    function _readAsideWidthPx() {
      try {
        const n = parseInt(localStorage.getItem(DETAIL_ASIDE_LS) || '', 10);
        if (!Number.isFinite(n)) return DETAIL_ASIDE_DEFAULT;
        return Math.min(DETAIL_ASIDE_MAX_ABS, Math.max(DETAIL_ASIDE_MIN, n));
      } catch {
        return DETAIL_ASIDE_DEFAULT;
      }
    }
    function _clampAsideWidth(w) {
      const maxW = Math.min(
        DETAIL_ASIDE_MAX_ABS,
        Math.max(DETAIL_ASIDE_MIN + 40, Math.floor(window.innerWidth * 0.55)),
      );
      return Math.max(DETAIL_ASIDE_MIN, Math.min(maxW, Math.round(w)));
    }
    const asideWidthPx = ref(_readAsideWidthPx());

    let splitDrag = false;
    let splitStartX = 0;
    let splitStartW = 0;
    function onAsideSplitMove(e) {
      if (!splitDrag) return;
      /* Dragging the handle right narrows the metadata column (moves split into aside). */
      asideWidthPx.value = _clampAsideWidth(
        splitStartW - (e.clientX - splitStartX),
      );
    }
    function onAsideSplitUp() {
      if (!splitDrag) return;
      splitDrag = false;
      window.removeEventListener('mousemove', onAsideSplitMove, true);
      window.removeEventListener('mouseup', onAsideSplitUp, true);
      try {
        localStorage.setItem(DETAIL_ASIDE_LS, String(asideWidthPx.value));
      } catch { /* ignore */ }
      nextTick(() => _measureCanvas());
    }
    function onAsideSplitDown(e) {
      splitDrag = true;
      splitStartX = e.clientX;
      splitStartW = asideWidthPx.value;
      window.addEventListener('mousemove', onAsideSplitMove, true);
      window.addEventListener('mouseup', onAsideSplitUp, true);
    }

    let recordController = null, recordSequence = 0;
    async function fetchRecord(id, opts = {}) {
      recordController?.abort();
      recordController = new AbortController();
      const signal = recordController.signal, token = ++recordSequence;
      const silent = !!(opts && opts.silent);
      if (!silent) {
        loading.value = true;
        error.value = null;
        record.value = null;
      }
      try {
        const next = await api.get(`/image/${id}`, { signal });
        if (signal.aborted || token !== recordSequence || Number(props.id) !== Number(id)) return;
        record.value = next;
        syncTagDraft();
      } catch (exc) {
        if (signal.aborted || token !== recordSequence) return;
        if (!silent) {
          error.value = exc;
          record.value = null;
        }
      } finally {
        if (token === recordSequence) loading.value = false;
      }
    }

    function onTagInput(v) { tagInput.value = v; }
    async function commitNewTag() {
      const s = String(tagInput.value || '').split(',').map((x) => x.trim())
        .filter(Boolean);
      if (!s.length) return;
      const set = new Set(tagDraft.value);
      const out = tagDraft.value.slice();
      for (const t of s) {
        if (!set.has(t)) {
          out.push(t);
          set.add(t);
        }
      }
      tagDraft.value = out;
      tagInput.value = '';
      await persistTags();
    }
    async function removeTag(idx) {
      if (idx < 0 || idx >= tagDraft.value.length) return;
      tagDraft.value = tagDraft.value.filter((_, i) => i !== idx);
      await persistTags();
    }

    async function persistTags() {
      const prevWait = tagPersistTail;
      let resolveNext = () => {};
      tagPersistTail = new Promise((r) => { resolveNext = r; });
      await prevWait;
      const id = props.id;
      gallerySaving.value = true;
      const prev = record.value;
      try {
        const out = await api.patch(`/image/${id}`, { tags: tagDraft.value.slice() });
        if (!out || Number(out.id) !== Number(id) || Number(out.id) !== Number(props.id)) {
          return;
        }
        record.value = out;
        syncTagDraft();
        vocabCacheClear();
      } catch (e) {
        if (prev && Number(prev.id) === Number(props.id)) {
          record.value = prev;
          syncTagDraft();
        }
      } finally {
        gallerySaving.value = false;
        resolveNext();
      }
    }

    async function toggleFavorite() {
      if (favSaving.value || !record.value) return;
      const g = record.value.gallery || {};
      const next = !g.favorite;
      favSaving.value = true;
      const prev = record.value;
      const optimistic = { ...record.value, gallery: { ...g, favorite: next, sync_status: 'pending' } };
      record.value = optimistic;
      try {
        record.value = await api.patch(`/image/${props.id}`, { favorite: next });
        syncTagDraft();
      } catch (e) {
        record.value = prev;
        syncTagDraft();
      } finally {
        favSaving.value = false;
      }
    }

    // The neighbour ids are computed server-side against the CURRENT
    // filter+sort, so they go stale the moment an image enters or leaves
    // that set — which is exactly what a fresh render does. `silent` is the
    // in-place refresh: it never nulls the ids and never touches
    // neighborsLoading (that flag is bound to the nav buttons' :disabled),
    // so an unchanged answer re-renders nothing at all.
    let neighborsController = null, neighborsSequence = 0;
    async function fetchNeighbors(id, opts = {}) {
      neighborsController?.abort();
      neighborsController = new AbortController();
      const signal = neighborsController.signal, token = ++neighborsSequence;
      const silent = !!(opts && opts.silent);
      if (!silent) {
        neighborsLoading.value = true;
        prevId.value = null;
        nextId.value = null;
      }
      try {
        const q = apiQueryObject();
        const nb = await api.get(`/image/${id}/neighbors`, { query: q, signal });
        // A silent refresh can land after the user moved on — the ids it
        // carries belong to the previous image, so drop them.
        if (signal.aborted || token !== neighborsSequence || Number(props.id) !== Number(id)) return;
        prevId.value = (typeof nb.prev_id === 'number') ? nb.prev_id : null;
        nextId.value = (typeof nb.next_id === 'number') ? nb.next_id : null;
      } catch (exc) {
        if (signal.aborted || token !== neighborsSequence) return;
        // Non-fatal: leave prev/next null, user can still navigate
        // manually. We don't surface this error — the main load state
        // is the authoritative one. A silent refresh keeps what it already
        // had instead of crippling the buttons over one flaky request.
        if (!silent) {
          prevId.value = null;
          nextId.value = null;
        }
      } finally {
        if (token === neighborsSequence) neighborsLoading.value = false;
      }
    }

    // One render batch = one image.upserted per file; coalesce the storm
    // into a single /neighbors round-trip.
    const NEIGHBORS_REFRESH_MS = 400;
    let neighborsRefreshTimer = null;
    function scheduleNeighborsRefresh() {
      if (neighborsRefreshTimer) return;
      neighborsRefreshTimer = setTimeout(() => {
        neighborsRefreshTimer = null;
        void fetchNeighbors(props.id, { silent: true });
      }, NEIGHBORS_REFRESH_MS);
    }
    function cancelNeighborsRefresh() {
      if (neighborsRefreshTimer) {
        clearTimeout(neighborsRefreshTimer);
        neighborsRefreshTimer = null;
      }
    }

    async function wrapTarget(mode) {
      // mode='first' → return the item that sort puts at the head
      // (i.e. what we'd wrap to when "next" is clicked at the tail).
      // mode='last'  → reverse the sort direction to grab the tail.
      const baseQ = apiQueryObject();
      const q = { ...baseQ, limit: 1, count: false };
      if (mode === 'last') {
        const cur = filterState.sort.dir || 'desc';
        q.dir = cur === 'desc' ? 'asc' : 'desc';
      }
      try {
        const page = await api.get('/images', { query: q });
        const items = Array.isArray(page.items) ? page.items : [];
        return (items[0] && typeof items[0].id === 'number') ? items[0].id : null;
      } catch {
        return null;
      }
    }

    // Not a ref: it guards a double-click / key-repeat from firing two
    // boundary lookups, and must NOT reach the buttons' :disabled (that
    // would be the very flash the silent refresh exists to avoid).
    let navBusy = false;

    // A null id means "we are at the end" — but it was computed when the
    // image opened, and the WS refresh above can be late or the socket down
    // (connection.js backs off up to 30 s). Re-check once before wrapping,
    // or a new render sitting right next to us gets skipped and we loop to
    // the far end of the set instead.
    async function gotoEdge(dir) {
      if (neighborsLoading.value || navBusy) return;
      const side = dir === 'prev' ? prevId : nextId;
      navBusy = true;
      try {
        let target = side.value;
        if (target == null) {
          cancelNeighborsRefresh();
          await fetchNeighbors(props.id, { silent: true });
          target = side.value;
        }
        if (target == null) {
          // Genuinely at the end → wrap to the other end of the set.
          target = await wrapTarget(dir === 'prev' ? 'last' : 'first');
        }
        if (target != null) {
          window.location.hash = `#/image/${target}`;
        }
      } finally {
        navBusy = false;
      }
    }

    function gotoPrev() { return gotoEdge('prev'); }
    function gotoNext() { return gotoEdge('next'); }

    function fit() {
      const iw = imgNatural.value.w;
      const ih = imgNatural.value.h;
      const cw = canvasSize.value.w;
      const ch = canvasSize.value.h;
      if (iw > 0 && ih > 0 && cw > 0 && ch > 0) {
        const s = Math.min(cw / iw, ch / ih);
        scale.value = Math.max(MIN_SCALE, Math.min(MAX_SCALE, s || 1));
      } else {
        scale.value = 1;
      }
      tx.value = 0;
      ty.value = 0;
    }
    function actualSize() {
      scale.value = 1;
      tx.value = 0;
      ty.value = 0;
    }
    function zoomIn() {
      scale.value = Math.min(MAX_SCALE, scale.value * ZOOM_STEP);
    }
    function zoomOut() {
      scale.value = Math.max(MIN_SCALE, scale.value / ZOOM_STEP);
    }
    function zoomInWheel() {
      scale.value = Math.min(MAX_SCALE, scale.value * WHEEL_ZOOM_STEP);
    }
    function zoomOutWheel() {
      scale.value = Math.max(MIN_SCALE, scale.value / WHEEL_ZOOM_STEP);
    }

    /**
     * Skip image prev/next when user types in a field; tag Autocomplete
     * hosts an <input> inside .dv-tagac.
     * @param {EventTarget | null} t
     * @returns {boolean}
     */
    function isEditableKeyTarget(t) {
      if (!t || t.nodeType !== 1) return false;
      const el = /** @type {Element} */ (t);
      if (el.closest && el.closest('.dv-tagac')) return true;
      if (el.classList && el.classList.contains('dv-fname-input')) return true;
      const name = el.tagName;
      if (name === 'INPUT' || name === 'TEXTAREA' || name === 'SELECT') return true;
      return /** @type {HTMLElement} */ (el).isContentEditable === true;
    }

    function _normPathKey(/** @type {string} */ p) {
      return String(p).replace(/\\/g, '/');
    }
    function _dirnameFilePath(/** @type {string} */ p) {
      const s = _normPathKey(p);
      const i = s.lastIndexOf('/');
      return i < 0 ? s : s.slice(0, i);
    }
    function _walkFolderNodes(/** @type {unknown} */ nodes, /** @type {{ id: number, path: string }[]} */ out) {
      if (!Array.isArray(nodes)) return;
      for (const n of nodes) {
        if (n && typeof n === 'object' && n.id != null && n.path != null) {
          out.push({ id: Number(n.id), path: String(n.path) });
        }
        if (n && typeof n === 'object' && Array.isArray(n.children)) {
          _walkFolderNodes(n.children, out);
        }
      }
    }
    async function loadFolderTree() {
      const data = await api.get('/folders');
      const out = /** @type {{ id: number, path: string }[]} */ ([]);
      _walkFolderNodes(data, out);
      folderTreeFlat.value = out;
    }
    function findParentFolderId(/** @type {string} */ filePath) {
      const want = _normPathKey(_dirnameFilePath(filePath));
      const list = folderTreeFlat.value;
      if (!list || !list.length) return null;
      for (const f of list) {
        if (_normPathKey(f.path).toLowerCase() === want.toLowerCase()) return f.id;
      }
      return null;
    }
    function closeRenameErr() { renameErr.value = ''; }
    async function startRename() {
      if (!record.value || renameBusy.value) return;
      renameErr.value = '';
      try {
        if (!folderTreeFlat.value) await loadFolderTree();
      } catch {
        renameErr.value = '无法加载目录列表';
        return;
      }
      nameEditDraft.value = String(record.value.filename || '');
      nameEditing.value = true;
      nextTick(() => { fnameInputRef.value && fnameInputRef.value.focus(); });
    }
    function cancelRename() {
      if (renameBusy.value) return;
      nameEditing.value = false;
      nameEditDraft.value = String(record.value && record.value.filename ? record.value.filename : '');
    }
    async function applyRename() {
      if (!nameEditing.value || !record.value) return;
      const cur = String(record.value.filename || '');
      const next = String(nameEditDraft.value || '').trim();
      if (!next) { cancelRename(); return; }
      if (next.includes('/') || next.includes('\\')) {
        renameErr.value = '文件名不能包含路径分隔符';
        nameEditing.value = false;
        nameEditDraft.value = cur;
        return;
      }
      if (next === cur) {
        nameEditing.value = false;
        return;
      }
      const tid = findParentFolderId(String(record.value.path || ''));
      if (tid == null) {
        renameErr.value = '无法解析图片所在目录，请重试或刷新目录树';
        nameEditing.value = false;
        nameEditDraft.value = cur;
        return;
      }
      renameBusy.value = true;
      try {
        const out = await api.post(`/image/${props.id}/move`, {
          target_folder_id: tid,
          rename: next,
        });
        record.value = out;
        nameEditing.value = false;
      } catch (e) {
        let msg = (e && e.message) ? String(e.message) : String(e);
        const det = e && e.details;
        if (det && typeof det.suggested_name === 'string' && det.suggested_name) {
          msg += ' — 建议: ' + det.suggested_name;
        }
        renameErr.value = msg;
        nameEditing.value = false;
        nameEditDraft.value = cur;
      } finally {
        renameBusy.value = false;
      }
    }

    function onCanvasWheel(/** @type {WheelEvent} */ e) {
      if (e.deltaY < 0) zoomInWheel();
      else if (e.deltaY > 0) zoomOutWheel();
    }

    function onDetailKeydown(/** @type {KeyboardEvent} */ e) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (nameEditing.value) {
          e.preventDefault();
          return;
        }
      }
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (delModal.value) return;
      if (isEditableKeyTarget(e.target)) return;
      if (neighborsLoading.value || !record.value) return;
      e.preventDefault();
      if (e.key === 'ArrowLeft') {
        void gotoPrev();
      } else {
        void gotoNext();
      }
    }

    function onImgLoad(ev) {
      const img = ev.target;
      imgNatural.value = {
        w: img.naturalWidth || 0,
        h: img.naturalHeight || 0,
      };
      fit();
    }

    // Pointer-based pan; we set setPointerCapture so drag-out-of-
    // canvas still tracks until pointerup, and we use pointer events
    // (not mousedown) so touch/stylus also work on Chromium ≥ 110.
    let dragging = false;
    let startX = 0, startY = 0, startTx = 0, startTy = 0;
    function onPointerDown(e) {
      if (e.button !== 0) return;
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      startTx = tx.value;
      startTy = ty.value;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      e.preventDefault();
    }
    function onPointerMove(e) {
      if (!dragging) return;
      tx.value = startTx + (e.clientX - startX);
      ty.value = startTy + (e.clientY - startY);
    }
    function onPointerUp(e) {
      if (!dragging) return;
      dragging = false;
      try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    }

    async function copy(key, text) {
      const payload = text == null ? '' : String(text);
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(payload);
        } else {
          const ta = document.createElement('textarea');
          ta.value = payload;
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand && document.execCommand('copy');
          document.body.removeChild(ta);
        }
        copiedKey.value = key;
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => { copiedKey.value = null; }, 1200);
      } catch {
        /* silent — the textarea fallback covers the common case; we
           don't want to spam the user if the browser blocks both. */
      }
    }

    // Canvas resize observer — keeps fit() honest when the user
    // resizes the window while staying on the detail page.
    let resizeObs = null;
    function _measureCanvas() {
      if (!canvasRef.value) return;
      canvasSize.value = {
        w: canvasRef.value.clientWidth,
        h: canvasRef.value.clientHeight,
      };
    }

    onMounted(() => {
      window.addEventListener('keydown', onDetailKeydown);
      fetchRecord(props.id);
      fetchNeighbors(props.id);
      nextTick(() => {
        _measureCanvas();
        if (typeof ResizeObserver !== 'undefined' && canvasRef.value) {
          resizeObs = new ResizeObserver(() => _measureCanvas());
          resizeObs.observe(canvasRef.value);
        }
      });
      unsubRecon = subscribeReconcile(() => {
        // Focus reconcile fires precisely when the set changed while the tab
        // was away, so it must be silent too — a plain fetch here nulls the
        // record and flashes the whole canvas on every tab-back.
        void fetchRecord(props.id, { silent: true });
        void fetchNeighbors(props.id, { silent: true });
      });
      unsubEvent = subscribeGalleryEvent((env) => {
        const t = env && env.type;
        const d = (env && env.data) || {};
        if (d.id != null && Number(d.id) !== Number(props.id)) {
          // Another image entered or left the set — a fresh render, or a
          // delete elsewhere. Our cached prev/next predate it, so refresh
          // them; without this, "previous" on the newest image still
          // believes it is at the head and wraps to the oldest one.
          if (t === EV.UPSERTED || t === EV.DELETED) scheduleNeighborsRefresh();
          return;
        }
        if (t === EV.DELETED) {
          error.value = { code: 'not_found', message: 'Image was removed' };
          record.value = null;
          return;
        }
        if (t === EV.UPSERTED) {
          // Silent refresh: full fetch would set record=null and flash the canvas
          // (e.g. metadata_sync wrote PNG chunks → watcher upsert).
          void fetchRecord(props.id, { silent: true });
          // Our own mtime/size may have moved us within the sort order.
          scheduleNeighborsRefresh();
          return;
        }
        if (t === EV.UPDATED) {
          if (!record.value) return;
          const g = { ...record.value.gallery || {} };
          if (d.version != null) g.version = d.version;
          if (d.favorite !== undefined) g.favorite = d.favorite;
          if (Array.isArray(d.tags)) g.tags = d.tags.slice();
          record.value = { ...record.value, gallery: g };
          syncTagDraft();
          return;
        }
        if (t === EV.SYNC) {
          if (!record.value) return;
          const g = { ...record.value.gallery || {} };
          if (d.sync_status != null) g.sync_status = d.sync_status;
          if (d.version != null) g.version = d.version;
          record.value = { ...record.value, gallery: g };
        }
      });
    });

    onBeforeUnmount(() => {
      recordController?.abort();
      neighborsController?.abort();
      window.removeEventListener('keydown', onDetailKeydown);
      window.removeEventListener('mousemove', onAsideSplitMove, true);
      window.removeEventListener('mouseup', onAsideSplitUp, true);
      if (unsubEvent) { unsubEvent(); unsubEvent = null; }
      if (unsubRecon) { unsubRecon(); unsubRecon = null; }
      stopVideo();
      cancelNeighborsRefresh();
      if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }
      if (copyTimer) { clearTimeout(copyTimer); copyTimer = null; }
    });

    watch(() => props.id, (newId) => {
      // Stop the outgoing clip before anything else. Vue reuses the <video>
      // element across records, so without this the old audio keeps playing
      // under the new one — and holding ← through a folder of clips stacks up
      // one soundtrack per item.
      stopVideo();
      posView.value = 'raw';
      rereadError.value = '';
      nameEditing.value = false;
      renameErr.value = '';
      folderTreeFlat.value = null;
      // A pending silent refresh would only duplicate the full load below.
      cancelNeighborsRefresh();
      fetchRecord(newId);
      fetchNeighbors(newId);
      // Reset zoom between images so the next image starts fit-to-
      // canvas rather than inheriting the previous image's zoom.
      scale.value = 1;
      tx.value = 0;
      ty.value = 0;
    });
    watch(() => apiQueryObject(), () => {
      cancelNeighborsRefresh();
      void fetchNeighbors(props.id);
    }, { deep: true });

    const meta = computed(() => (record.value && record.value.metadata) || {});
    const generation = computed(() => {
      const value = meta.value && meta.value.generation;
      return value && typeof value === 'object' ? value : {};
    });
    const plv4 = computed(() => generation.value.plv4 || null);
    const isNovelAI = computed(() => generation.value.provider === 'novelai');
    const novelAICharacters = computed(() => {
      const rows = generation.value && generation.value.characters;
      if (!Array.isArray(rows)) return [];
      return rows.filter((row) => row && typeof row === 'object')
        .map((row, i) => ({
          index: Number.isFinite(Number(row.index)) ? Number(row.index) : i + 1,
          positive_prompt: row.positive_prompt == null ? null : String(row.positive_prompt),
          negative_prompt: row.negative_prompt == null ? null : String(row.negative_prompt),
        }));
    });
    const novelAICombinedPositive = computed(() => {
      if (!isNovelAI.value) return '';
      return joinNovelAIPromptParts([
        meta.value && meta.value.positive_prompt,
        ...novelAICharacters.value.map((row) => row.positive_prompt),
      ]);
    });
    const novelAICombinedNegative = computed(() => {
      if (!isNovelAI.value) return '';
      return joinNovelAIPromptParts([
        meta.value && meta.value.negative_prompt,
        ...novelAICharacters.value.map((row) => row.negative_prompt),
      ]);
    });
    const displayPositive = computed(() => {
      const m = meta.value;
      if (!m || typeof m !== 'object') return null;
      if (posView.value === 'norm') {
        const n = m.positive_prompt_normalized;
        if (n != null && String(n).length) return String(n);
        return null;
      }
      const p = m.positive_prompt;
      if (p != null && String(p).length) return String(p);
      return null;
    });
    // LoRA syntax is embedded in the raw positive prompt as
    // ``<lora:name:weight>`` (also ``<lyco:…>`` / ``<hypernet:…>``) — the §8.8
    // normalisation pipeline strips it, so we always parse the RAW prompt
    // (independent of the 原文/归一化 toggle) to surface it as its own row.
    const loras = computed(() => {
      if (plv4.value) return (plv4.value.loras || []).map(row => {
        const interval = row.schedule || [0, 1];
        const weight = row.model_strength == null ? '' : row.clip_strength === row.model_strength
          ? String(row.model_strength) : 'model ' + row.model_strength + ' · clip ' + row.clip_strength;
        const schedule = interval[0] === 0 && interval[1] === 1 ? '' : interval.join('–');
        return { name: row.name || row.raw, weight: [weight, schedule].filter(Boolean).join(' · '),
          raw: schedule ? '[' + row.raw + ', :' + interval.join(',') + ']' : row.raw };
      });
      const m = meta.value;
      const src = m && m.positive_prompt;
      if (!src) return [];
      const out = [];
      const re = /<(?:lora|lyco|hypernet):([^:>]+)(?::([^:>]+))?(?::([^>]+))?>/gi;
      let mm;
      while ((mm = re.exec(String(src))) !== null) {
        const name = (mm[1] || '').trim();
        if (!name) continue;
        const w = mm[2] != null ? String(mm[2]).trim() : '';
        out.push({ name, weight: w || null, raw: mm[0] });
      }
      return out;
    });
    const lorasText = computed(() => loras.value.map((l) => l.raw).join(', '));

    const gallery = computed(() => (record.value && record.value.gallery) || {});
    const size = computed(() => (record.value && record.value.size) || {});
    const folder = computed(() => (record.value && record.value.folder) || {});

    // -- video (schema v8) ---------------------------------------------------
    // The detail page is deliberately ONE page: everything on the right (the
    // metadata, favourite, tags, delete) is identical for a clip, and only the
    // left canvas swaps the <img> for a <video>. Two pages would have meant
    // two copies of the rename box, the tag editor and the delete modal.
    const isVideo = computed(() => !!record.value && record.value.media_kind === 'video');
    const vinfo = computed(() => (record.value && record.value.video) || {});
    const videoEl = ref(null);
    const vPlaying = ref(false);
    const vCurrentMs = ref(0);
    const vDurationMs = ref(0);
    const vMuted = ref(videoPrefs.muted);
    const vVolume = ref(videoPrefs.volume);
    const vLoop = ref(videoPrefs.loop);
    const vRate = ref(1);
    const V_RATES = [0.25, 0.5, 1, 1.5, 2];
    /** Seconds one frame lasts; 1/24 is only the fallback for an unprobed clip. */
    const vFrameStep = computed(() => {
      const fps = Number(vinfo.value && vinfo.value.fps);
      return Number.isFinite(fps) && fps > 0 ? 1 / fps : 1 / 24;
    });
    const vDurationLabel = computed(() => {
      const ms = vDurationMs.value || (vinfo.value && vinfo.value.duration_ms) || 0;
      return ms ? fmtClock(ms) : '';
    });
    const vCurrentLabel = computed(() => fmtClock(vCurrentMs.value));

    function fmtClock(ms) {
      const total = Math.max(0, Math.floor(Number(ms) / 1000));
      const s = total % 60;
      const m = Math.floor(total / 60) % 60;
      const h = Math.floor(total / 3600);
      const ss = String(s).padStart(2, '0');
      if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`;
      return `${m}:${ss}`;
    }

    /** Halt and reset playback state — on navigation and on unmount. */
    function stopVideo() {
      const el = videoEl.value;
      if (el) {
        try { el.pause(); } catch { /* element already torn down */ }
      }
      vPlaying.value = false;
      vCurrentMs.value = 0;
      vDurationMs.value = 0;
      vRate.value = 1;
    }

    function onVideoLoaded(e) {
      const el = e.target;
      vDurationMs.value = Number.isFinite(el.duration) ? Math.round(el.duration * 1000) : 0;
      // Apply the remembered preferences to the freshly created element. They
      // cannot be plain bindings: `muted` in particular must be set as a
      // property before the first play() or the browser refuses autoplay.
      el.muted = vMuted.value;
      el.volume = vVolume.value;
      el.loop = vLoop.value;
      el.playbackRate = vRate.value;
      if (videoPrefs.autoplay) {
        // Must come after `muted` is set as a property, or the browser judges
        // the play() against the element's audible state and refuses it.
        // A refusal is not an error to surface: the clip simply waits on its
        // first frame, which is the autoplay-off experience.
        const p = el.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    }
    function onVideoTime(e) {
      vCurrentMs.value = Math.round((e.target.currentTime || 0) * 1000);
    }
    function vTogglePlay() {
      const el = videoEl.value;
      if (!el) return;
      if (el.paused) {
        const p = el.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } else {
        el.pause();
      }
    }
    function vSeekTo(ms) {
      const el = videoEl.value;
      if (!el) return;
      const dur = Number.isFinite(el.duration) ? el.duration : 0;
      const t = Math.max(0, Math.min(dur || 0, Number(ms) / 1000));
      el.currentTime = t;
      vCurrentMs.value = Math.round(t * 1000);
    }
    /** ±n seconds, clamped. The scrub buttons; there is no keyboard binding
     *  for this — ←/→ stay "previous / next item" across images and clips. */
    function vSkip(seconds) {
      const el = videoEl.value;
      if (!el) return;
      vSeekTo((el.currentTime + Number(seconds)) * 1000);
    }
    /** One frame either way. Pauses first: stepping while playing just fights
     *  the playhead, and inspecting a single frame is the entire point. */
    function vStepFrame(dir) {
      const el = videoEl.value;
      if (!el) return;
      el.pause();
      vSeekTo((el.currentTime + Math.sign(dir) * vFrameStep.value) * 1000);
    }
    function vSetVolume(v) {
      const el = videoEl.value;
      const val = Math.max(0, Math.min(1, Number(v)));
      vVolume.value = val;
      if (el) el.volume = val;
      // Nudging the slider up from zero is how people unmute; honour that
      // rather than leaving them dragging a silent control.
      if (val > 0 && vMuted.value) vSetMuted(false);
      setVideoPref('volume', val);
    }
    function vSetMuted(m) {
      const el = videoEl.value;
      vMuted.value = !!m;
      if (el) el.muted = vMuted.value;
      setVideoPref('muted', vMuted.value);
    }
    function vSetLoop(l) {
      const el = videoEl.value;
      vLoop.value = !!l;
      if (el) el.loop = vLoop.value;
      setVideoPref('loop', vLoop.value);
    }
    function vSetRate(r) {
      const el = videoEl.value;
      const val = Number(r) || 1;
      vRate.value = val;
      if (el) el.playbackRate = val;
    }
    /** Grab the displayed frame as a PNG — the bridge from a clip back into
     *  the still pipeline (Krita, inpainting, a reference image). */
    function vExportFrame() {
      const el = videoEl.value;
      if (!el || !el.videoWidth) return;
      try {
        const c = document.createElement('canvas');
        c.width = el.videoWidth;
        c.height = el.videoHeight;
        c.getContext('2d').drawImage(el, 0, 0, c.width, c.height);
        const base = (record.value && record.value.filename || 'frame')
          .replace(/\.[^.]+$/, '');
        const stamp = String(Math.round(vCurrentMs.value)).padStart(6, '0');
        c.toBlob((blob) => {
          if (!blob) return;
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${base}_${stamp}ms.png`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          // Revoke on the next tick: revoking synchronously can beat the
          // download off the mark in Chromium.
          setTimeout(() => URL.revokeObjectURL(url), 0);
        }, 'image/png');
      } catch (err) {
        console.warn('[xyz-gallery] frame export failed', err);
      }
    }

    const hasWorkflow = computed(() => !!meta.value.has_workflow);

    const syncStatusBadge = computed(() => {
      const s = gallery.value.sync_status;
      if (s === 'pending') return 'pending';
      if (s === 'failed') return 'failed';
      return null;
    });
    const dlImageBusy = ref(false);
    const workflowUrl = computed(() =>
      record.value ? `${BASE_URL}/image/${record.value.id}/workflow.json` : '#');
    const scalePct = computed(() => Math.round(scale.value * 100));

    const imgStyle = computed(() => ({
      transform:
        `translate(-50%, -50%) translate(${tx.value}px, ${ty.value}px) scale(${scale.value})`,
      transformOrigin: 'center center',
      cursor: dragging ? 'grabbing' : 'grab',
    }));

    function onWorkflowClick(e) {
      // Defence-in-depth: aria-disabled + pointer-events:none already
      // block activation, but older browsers may still follow <a
      // href="#">, so guard at the event layer too.
      if (!hasWorkflow.value) {
        e.preventDefault();
        e.stopPropagation();
      }
    }

    function openDelModal() {
      delErr.value = '';
      delModal.value = true;
    }
    function closeDelModal() {
      if (!delBusy.value) delModal.value = false;
    }

    function onSendToKrita() {
      if (!record.value) return;
      openKritaSend([record.value.id]);
    }

    async function onDownloadImage() {
      if (!record.value) return;
      dlImageBusy.value = true;
      try {
        await executeImageDownload(record.value.id, { isVideo: isVideo.value });
      } catch {
        /* ignore */
      } finally {
        dlImageBusy.value = false;
      }
    }

    async function onDeleteConfirmed() {
      if (!record.value) return;
      delErr.value = '';
      delBusy.value = true;
      try {
        await api.del(`/image/${props.id}`);
        delModal.value = false;
        window.location.hash = '#/';
      } catch (e) {
        delErr.value = (e && e.message) ? String(e.message) : String(e);
      } finally {
        delBusy.value = false;
      }
    }

    const deleteModalLines = computed(() => {
      const r = record.value;
      if (!r) return ['Delete this image?'];
      const bytes = size.value && size.value.bytes != null ? size.value.bytes : 0;
      return [
        'Permanently delete "' + String(r.filename) + '" (#' + String(r.id) + ')?',
        'Approx. size: ' + fmtBytesDv(bytes) + ' — disk file and index row are removed.',
      ];
    });

    return {
      loading, error, record, meta, generation, isNovelAI, novelAICharacters,
      novelAICombinedPositive, novelAICombinedNegative,
      gallery, size, folder,
      posView, displayPositive, loras, lorasText, plv4, rereadBusy, rereadError, rereadMetadata,
      prevId, nextId, neighborsLoading,
      scale, tx, ty, scalePct,
      asideWidthPx, onAsideSplitDown,
      canvasRef, imgStyle, copiedKey,
      hasWorkflow, workflowUrl, dlImageBusy, onDownloadImage, onSendToKrita,
      isVideo, vinfo, videoEl, V_RATES,
      vPlaying, vCurrentMs, vDurationMs, vMuted, vVolume, vLoop, vRate,
      vCurrentLabel, vDurationLabel,
      onVideoLoaded, onVideoTime, vTogglePlay, vSeekTo, vSkip, vStepFrame,
      vSetVolume, vSetMuted, vSetLoop, vSetRate, vExportFrame,
      vocabAutocompleteMatch,
      developerMode,
      syncStatusBadge,
      tagDraft, tagInput, onTagInput, commitNewTag, removeTag,
      gallerySaving, toggleFavorite, favSaving,
      onImgLoad,
      onPointerDown, onPointerMove, onPointerUp,
      onCanvasWheel,
      fit, actualSize, zoomIn, zoomOut,
      gotoPrev, gotoNext, copy,
      onWorkflowClick,
      delModal, delBusy, delErr, openDelModal, closeDelModal, onDeleteConfirmed,
      fmtBytesDv,
      deleteModalLines,
      nameEditing, nameEditDraft, renameBusy, renameErr, fnameInputRef,
      startRename, cancelRename, applyRename, closeRenameErr,
    };
  },
  template: `
    <section class="dv">
      <header class="dv-head">
        <IconButton href="#/" class="ib" text="Back" title="Back to grid" />
        <h2 class="dv-title">
          <span v-if="record" class="dv-title-row">
            <span v-if="syncStatusBadge"
                  class="tc-sync"
                  :class="'tc-sync-'+syncStatusBadge"
                  :title="syncStatusBadge==='pending' ? 'Metadata sync: pending' : 'Metadata sync: failed'"
                  aria-label="metadata sync" />
            <template v-if="developerMode">#{{ record.id }} &mdash; </template>{{ record.filename }}
          </span>
          <span v-else-if="loading" class="muted">Loading…</span>
          <span v-else-if="error" class="error">
            {{ error.code || 'error' }}: {{ error.message }}
          </span>
        </h2>
        <!-- Operations live up here, not at the bottom of the right pane:
             they used to be a scroll away behind the metadata, which is a
             long way to travel for "delete this". Previous/Next moved the
             other way — onto the canvas, where the eye already is. -->
        <nav class="dv-ops" aria-label="operations">
          <IconButton
            class="ib ib--op"
            icon="download"
            :text="isVideo ? 'Video' : 'Image'"
            :title="dlImageBusy ? 'Preparing…' : (isVideo ? 'Download video' : 'Download image')"
            :disabled="dlImageBusy || !record"
            @click="onDownloadImage" />
          <IconButton
            class="ib ib--op"
            icon="braces"
            text="Workflow"
            :title="hasWorkflow ? 'Download the workflow JSON' : 'This file carries no workflow'"
            :disabled="!hasWorkflow"
            :href="hasWorkflow ? workflowUrl : ''"
            :download="true"
            @click="onWorkflowClick" />
          <IconButton
            v-if="!isVideo"
            class="ib ib--op"
            icon="brush"
            text="Krita"
            title="Open it in Krita as a layer or a new document"
            :disabled="!record"
            @click="onSendToKrita" />
          <IconButton
            class="ib ib--op ib--danger"
            icon="trash"
            text="Delete"
            :title="isVideo ? 'Permanently delete this video' : 'Permanently delete this image'"
            :disabled="delBusy || !record"
            @click="openDelModal" />
        </nav>
      </header>

      <div v-if="error && !loading" class="error dv-error">
        <strong>{{ error.code || 'error' }}</strong>: {{ error.message }}
      </div>

      <div v-else class="dv-body">
        <MediaBrowser :current-id="id" />
        <div class="dv-left">
          <!-- A clip gets the plain canvas: pan/zoom on a playing video fights
               the scrub bar for the same pointer, and the frame is already
               fitted. Stills keep every gesture they had. -->
          <div class="dv-canvas"
               ref="canvasRef"
               @pointerdown="isVideo ? null : onPointerDown($event)"
               @pointermove="isVideo ? null : onPointerMove($event)"
               @pointerup="isVideo ? null : onPointerUp($event)"
               @pointercancel="isVideo ? null : onPointerUp($event)"
               @wheel="isVideo ? null : onCanvasWheel($event)">
            <video v-if="isVideo && record && record.raw_url"
                   ref="videoEl"
                   class="dv-video"
                   :src="record.raw_url"
                   playsinline
                   preload="metadata"
                   @loadedmetadata="onVideoLoaded"
                   @timeupdate="onVideoTime"
                   @play="vPlaying = true"
                   @pause="vPlaying = false"
                   @dblclick="vTogglePlay"></video>
            <img v-else-if="record && record.raw_url"
                 class="dv-img"
                 :src="record.raw_url"
                 :style="imgStyle"
                 draggable="false"
                 @load="onImgLoad"
                 alt="" />
            <div v-else-if="loading" class="muted dv-canvas-hint">Loading…</div>

            <!-- On the canvas, not in the corner: this is where the eye already
                 is. The .stop on pointerdown keeps a click off the pan handler,
                 which would otherwise start a drag under the button.
                 (No backticks in here: this whole template is a JS template
                 literal, and one would end it mid-comment.) -->
            <IconButton
              class="ib dv-cnav dv-cnav--prev"
              icon="chevronLeft"
              text="Previous"
              :text-sr-only="true"
              title="Previous (wraps)"
              :disabled="neighborsLoading || !record"
              @pointerdown.stop
              @click.stop="gotoPrev" />
            <IconButton
              class="ib dv-cnav dv-cnav--next"
              icon="chevronRight"
              text="Next"
              :text-sr-only="true"
              title="Next (wraps)"
              :disabled="neighborsLoading || !record"
              @pointerdown.stop
              @click.stop="gotoNext" />
          </div>
          <div v-if="isVideo" class="dv-player">
            <div class="dv-player-scrub">
              <button type="button"
                      class="dv-vbtn dv-vbtn--play"
                      :title="vPlaying ? 'Pause' : 'Play'"
                      @click="vTogglePlay">{{ vPlaying ? '❚❚' : '▶' }}</button>
              <span class="dv-vtime">{{ vCurrentLabel }}</span>
              <input type="range"
                     class="dv-vseek"
                     min="0"
                     :max="vDurationMs || 0"
                     step="1"
                     :value="vCurrentMs"
                     :disabled="!vDurationMs"
                     aria-label="Seek"
                     @input="vSeekTo($event.target.value)" />
              <span class="dv-vtime muted">{{ vDurationLabel }}</span>
            </div>
            <div class="dv-player-row">
              <button type="button" class="dv-vbtn" title="Back 5 s" @click="vSkip(-5)">« 5s</button>
              <button type="button" class="dv-vbtn" title="Previous frame" @click="vStepFrame(-1)">◀|</button>
              <button type="button" class="dv-vbtn" title="Next frame" @click="vStepFrame(1)">|▶</button>
              <button type="button" class="dv-vbtn" title="Forward 5 s" @click="vSkip(5)">5s »</button>

              <span class="dv-vsep" aria-hidden="true"></span>

              <button type="button"
                      class="dv-vbtn"
                      :class="{ active: vMuted }"
                      :title="vMuted ? 'Unmute' : 'Mute'"
                      @click="vSetMuted(!vMuted)">{{ vMuted ? '🔇' : '🔊' }}</button>
              <input type="range"
                     class="dv-vvol"
                     min="0" max="1" step="0.01"
                     :value="vVolume"
                     aria-label="Volume"
                     @input="vSetVolume($event.target.value)" />

              <span class="dv-vsep" aria-hidden="true"></span>

              <label class="dv-vfield">
                <span class="muted">speed</span>
                <select :value="vRate" @change="vSetRate($event.target.value)">
                  <option v-for="r in V_RATES" :key="r" :value="r">{{ r }}×</option>
                </select>
              </label>
              <label class="dv-vfield" title="Loop this clip">
                <input type="checkbox" :checked="vLoop" @change="vSetLoop($event.target.checked)" />
                <span class="muted">loop</span>
              </label>

              <span class="dv-vsep" aria-hidden="true"></span>

              <button type="button"
                      class="dv-vbtn"
                      title="Save the frame on screen as a PNG"
                      @click="vExportFrame">Save frame</button>
            </div>
          </div>
          <div v-else class="dv-zoom">
            <button type="button" @click="fit" title="Fit to screen">Fit</button>
            <button type="button" @click="actualSize" title="1:1 (actual size)">1:1</button>
            <button type="button" @click="zoomOut" title="Zoom out">−</button>
            <button type="button" @click="zoomIn" title="Zoom in">+</button>
            <span class="dv-zoom-pct muted">{{ scalePct }}%</span>
          </div>
        </div>
        <div class="dv-splitter"
             role="separator"
             aria-orientation="vertical"
             title="Drag to resize image vs details"
             @mousedown.prevent="onAsideSplitDown"></div>
        <aside class="dv-right" :style="{ flex: '0 0 ' + asideWidthPx + 'px', width: asideWidthPx + 'px' }">
          <template v-if="record">
            <section class="dv-sec-block" :aria-label="isVideo ? 'video data' : 'image data'">
              <h3 class="dv-sec">{{ isVideo ? 'Video data' : 'Image data' }}</h3>
              <dl class="dv-meta">
                <dt>File name</dt>
                <dd class="dv-fname-wrap">
                  <template v-if="!nameEditing">
                    <code class="dv-fname-read"
                          :title="record.filename"
                          @dblclick="startRename">{{ record.filename }}</code>
                    <button type="button"
                            class="dv-fname-pencil"
                            :disabled="renameBusy"
                            title="Rename (or double-click name)"
                            aria-label="Rename file"
                            @click="startRename">✎</button>
                  </template>
                  <div v-else class="dv-fname-edit" role="group" aria-label="Rename file">
                    <input ref="fnameInputRef"
                           class="dv-fname-input"
                           v-model="nameEditDraft"
                           type="text"
                           :disabled="renameBusy"
                           autocomplete="off"
                           @keydown.enter.prevent="applyRename"
                           @keydown.esc.prevent="cancelRename" />
                    <button type="button" class="dv-fname-ok" :disabled="renameBusy" title="Save" @click="applyRename">✓</button>
                    <button type="button" class="dv-fname-x" :disabled="renameBusy" title="Cancel" @click="cancelRename">✕</button>
                  </div>
                </dd>
                <dt>Folder</dt>
                <dd>
                  <code>{{ folder.display_name || '—' }}</code>
                  <span v-if="folder.kind" class="muted"> ({{ folder.kind }})</span>
                </dd>
                <dt>Size</dt>
                <dd>
                  <template v-if="size.width && size.height">
                    {{ size.width }} &times; {{ size.height }}
                  </template>
                  <span v-else class="muted">—</span>
                  <!-- Duration rides on the dimensions line rather than a row
                       of its own: it is the same kind of fact about the file. -->
                  <span v-if="isVideo && vDurationLabel" class="dv-dur"> · {{ vDurationLabel }}</span>
                  <span v-if="size.bytes" class="muted dv-bytes"> ({{ fmtBytesDv(size.bytes) }})</span>
                </dd>
                <template v-if="isVideo">
                  <dt>Video</dt>
                  <dd>
                    <code v-if="vinfo.vcodec">{{ vinfo.vcodec }}</code>
                    <span v-if="vinfo.fps" class="muted"> · {{ Math.round(vinfo.fps * 100) / 100 }} fps</span>
                    <span class="muted"> · {{ vinfo.has_audio ? 'with audio' : 'no audio' }}</span>
                  </dd>
                </template>
                <dt>Created</dt>
                <dd>{{ record.created_at || '—' }}</dd>
              </dl>
            </section>

            <section class="dv-sec-block" aria-label="gallery data">
              <h3 class="dv-sec">Gallery data</h3>
              <dl class="dv-meta">
                <dt>Favorite</dt>
                <dd>
                  <button type="button"
                          class="dv-fav"
                          :class="{ active: gallery.favorite }"
                          :aria-pressed="gallery.favorite ? 'true' : 'false'"
                          :disabled="favSaving"
                          :title="gallery.favorite ? 'Unfavorite' : 'Favorite'"
                          @click="toggleFavorite">
                    <span class="dv-fav-icon" aria-hidden="true">{{ gallery.favorite ? '♥' : '♡' }}</span>
                  </button>
                </dd>
                <dt>Tags</dt>
                <dd class="dv-tags-block">
                  <div class="dv-tags-row">
                    <ul v-if="tagDraft && tagDraft.length" class="dv-tags dv-tags--chips">
                      <li v-for="(t, i) in tagDraft" :key="'tag-'+i+'-'+t" class="dv-tag">
                        <code>{{ t }}</code>
                        <button type="button"
                                class="dv-tag-x"
                                :disabled="gallerySaving"
                                @click="removeTag(i)"
                                :aria-label="'remove '+t">×</button>
                      </li>
                    </ul>
                    <span v-else class="dv-tags-empty muted" role="status">(none)</span>
                  </div>
                  <div class="dv-add-tag-row">
                    <span class="dv-add-tag-label">Add tag:</span>
                    <Autocomplete class="dv-tagac dv-tagac--detail"
                                  fetch-kind="tags"
                                  :vocab-match-mode="vocabAutocompleteMatch"
                                  :disabled="gallerySaving"
                                  placeholder="Type and press Enter"
                                  :model-value="tagInput"
                                  @update:model-value="onTagInput"
                                  @commit="commitNewTag" />
                  </div>
                </dd>
              </dl>
            </section>

            <section class="dv-sec-block" aria-label="generation data">
              <h3 class="dv-sec">{{ isNovelAI ? 'NovelAI data' : 'ComfyUI data' }}</h3>
              <button type="button" class="dv-copy" :disabled="rereadBusy || gallerySaving || favSaving || gallery.sync_status === 'pending'"
                      title="Re-read this file's generation metadata; the original file is unchanged"
                      @click="rereadMetadata">{{ rereadBusy ? 'Reading…' : 'Re-read metadata' }}</button>
              <p v-if="rereadError" class="error" role="alert">{{ rereadError }}</p>
              <dl class="dv-meta">
                <dt>Model</dt>
                <dd><code v-if="meta.model">{{ meta.model }}</code><span v-else class="muted">—</span></dd>
                <template v-if="loras.length">
                  <dt>
                    LoRA
                    <button type="button" class="dv-copy"
                            @click="copy('loras', lorasText)">
                      {{ copiedKey === 'loras' ? 'Copied!' : 'Copy' }}
                    </button>
                  </dt>
                  <dd>
                    <ul class="dv-loras">
                      <li v-for="(l, i) in loras" :key="'lora-'+i+'-'+l.name" class="dv-lora">
                        <code class="dv-lora-name" :title="l.raw">{{ l.name }}</code>
                        <span v-if="l.weight != null" class="dv-lora-w">{{ l.weight }}</span>
                      </li>
                    </ul>
                  </dd>
                </template>
                <dt>
                  Seed
                  <button type="button" class="dv-copy"
                          :disabled="meta.seed == null"
                          @click="copy('seed', meta.seed)">
                    {{ copiedKey === 'seed' ? 'Copied!' : 'Copy' }}
                  </button>
                </dt>
                <dd><code v-if="meta.seed != null">{{ meta.seed }}</code><span v-else class="muted">—</span></dd>
                <dt>Steps</dt>
                <dd><code v-if="meta.steps != null">{{ meta.steps }}</code><span v-else class="muted">—</span></dd>
                <dt>CFG</dt>
                <dd><code v-if="meta.cfg != null">{{ meta.cfg }}</code><span v-else class="muted">—</span></dd>
                <dt>Sampler</dt>
                <dd><code v-if="meta.sampler">{{ meta.sampler }}</code><span v-else class="muted">—</span></dd>
                <dt>Scheduler</dt>
                <dd><code v-if="meta.scheduler">{{ meta.scheduler }}</code><span v-else class="muted">—</span></dd>
                <dt v-if="isNovelAI" class="dv-nai-combined-actions">
                  <span>General + all characters</span>
                  <span class="dv-nai-combined-buttons">
                    <button type="button" class="dv-copy dv-nai-combined-copy"
                            :disabled="!novelAICombinedPositive"
                            @click="copy('nai-combined-positive', novelAICombinedPositive)">
                      {{ copiedKey === 'nai-combined-positive' ? 'Copied positive!' : 'Copy positive' }}
                    </button>
                    <button type="button" class="dv-copy dv-nai-combined-copy"
                            :disabled="!novelAICombinedNegative"
                            @click="copy('nai-combined-negative', novelAICombinedNegative)">
                      {{ copiedKey === 'nai-combined-negative' ? 'Copied negative!' : 'Copy negative' }}
                    </button>
                  </span>
                </dt>
                <dt>
                  Positive prompt
                  <span v-if="!plv4" class="dv-prompt-mode" role="group" aria-label="positive prompt view">
                    <button type="button"
                            class="dv-prompt-mode-btn"
                            :class="{ active: posView === 'raw' }"
                            :aria-pressed="posView === 'raw' ? 'true' : 'false'"
                            @click="posView = 'raw'">原文</button>
                    <button type="button"
                            class="dv-prompt-mode-btn"
                            :class="{ active: posView === 'norm' }"
                            :aria-pressed="posView === 'norm' ? 'true' : 'false'"
                            @click="posView = 'norm'">归一化</button>
                  </span>
                  <button v-if="!plv4" type="button" class="dv-copy"
                          :disabled="!displayPositive"
                          @click="copy('positive', displayPositive)">
                    {{ copiedKey === 'positive' ? 'Copied!' : 'Copy' }}
                  </button>
                </dt>
                <dd>
                  <PLV4Prompt v-if="plv4" :key="record.id + '-positive'" :snapshot="plv4.positive"
                              :copied="copiedKey === 'positive'" @copy="copy('positive', $event)" />
                  <pre v-else-if="displayPositive" class="dv-prompt">{{ displayPositive }}</pre>
                  <span v-else class="muted">—</span>
                </dd>
                <dt>
                  Negative prompt
                  <button v-if="!plv4" type="button" class="dv-copy"
                          :disabled="!meta.negative_prompt"
                          @click="copy('negative', meta.negative_prompt)">
                    {{ copiedKey === 'negative' ? 'Copied!' : 'Copy' }}
                  </button>
                </dt>
                <dd>
                  <PLV4Prompt v-if="plv4 && plv4.negative" :key="record.id + '-negative'" :snapshot="plv4.negative"
                              :copied="copiedKey === 'negative'" @copy="copy('negative', $event)" />
                  <pre v-else-if="!plv4 && meta.negative_prompt" class="dv-prompt">{{ meta.negative_prompt }}</pre>
                  <span v-else class="muted">—</span>
                </dd>
                <template v-if="isNovelAI && novelAICharacters.length">
                  <dt>Character prompts</dt>
                  <dd class="dv-nai-characters">
                    <article v-for="character in novelAICharacters"
                             :key="'nai-character-'+character.index"
                             class="dv-nai-character">
                      <h4 class="dv-nai-character-title">Character {{ character.index }}</h4>
                      <div class="dv-nai-prompt-block">
                        <div class="dv-nai-prompt-head">
                          <span>Positive prompt</span>
                          <button type="button" class="dv-copy"
                                  :disabled="!character.positive_prompt"
                                  @click="copy('character-positive-'+character.index, character.positive_prompt)">
                            {{ copiedKey === 'character-positive-'+character.index ? 'Copied!' : 'Copy' }}
                          </button>
                        </div>
                        <pre v-if="character.positive_prompt" class="dv-prompt">{{ character.positive_prompt }}</pre>
                        <span v-else class="muted">—</span>
                      </div>
                      <div class="dv-nai-prompt-block">
                        <div class="dv-nai-prompt-head">
                          <span>Negative prompt</span>
                          <button type="button" class="dv-copy"
                                  :disabled="!character.negative_prompt"
                                  @click="copy('character-negative-'+character.index, character.negative_prompt)">
                            {{ copiedKey === 'character-negative-'+character.index ? 'Copied!' : 'Copy' }}
                          </button>
                        </div>
                        <pre v-if="character.negative_prompt" class="dv-prompt">{{ character.negative_prompt }}</pre>
                        <span v-else class="muted">—</span>
                      </div>
                    </article>
                  </dd>
                </template>
              </dl>
            </section>

            <!-- The Operations block used to live here, below every metadata
                 section — so reaching Delete meant scrolling past the prompt.
                 It is the top bar's right-hand group now. -->
          </template>
          <div v-else-if="loading" class="dv-meta muted">Loading…</div>
        </aside>
      </div>
      <ConfirmModal
        v-if="delModal"
        :title="isVideo ? 'Delete video' : 'Delete image'"
        :lines="deleteModalLines"
        confirm-label="Delete"
        cancel-label="Cancel"
        :danger="true"
        :busy="delBusy"
        @cancel="closeDelModal"
        @confirm="onDeleteConfirmed"
      />
      <div v-if="renameErr" class="cm-overlay" @click.self="closeRenameErr">
        <div class="cm-panel" role="alertdialog">
          <header class="cm-head">
            <h2 class="cm-title">Rename</h2>
            <button type="button" class="cm-x" @click="closeRenameErr">×</button>
          </header>
          <div class="cm-body">
            <p class="cm-line">{{ renameErr }}</p>
          </div>
          <footer class="cm-foot cm-foot--single">
            <button type="button" class="cm-btn" @click="closeRenameErr">OK</button>
          </footer>
        </div>
      </div>
      <p v-if="delErr" class="error dv-del-err">{{ delErr }}</p>
    </section>
  `,
});

export default DetailView;
