// A bounded, bidirectional thumbnail window. The active item can be sought
// directly; neither locating it nor scrolling ever walks from the first page.
import {
  defineComponent, ref, shallowRef, computed, watch, nextTick, onMounted, onBeforeUnmount,
} from 'vue';
import * as api from '../api.js';
import { apiQueryObject } from '../stores/filters.js';
import { subscribeGalleryEvent, subscribeReconcile, EV } from '../stores/connection.js';
import { IconButton } from './IconButton.js';
import { formatDuration } from './ThumbCard.js';

const ROW = 88, PAGE = 40, MAX_ITEMS = 240, OVERSCAN = 3;
const COLLAPSED_KEY = 'xyz_gallery.detail_browser_collapsed.v1';

function initialCollapsed() {
  try {
    const saved = localStorage.getItem(COLLAPSED_KEY);
    if (saved !== null) return saved === 'true';
  } catch { /* private browsing */ }
  return window.innerWidth < 1000;
}

export const MediaBrowser = defineComponent({
  name: 'MediaBrowser',
  components: { IconButton },
  props: { currentId: { type: Number, required: true } },
  setup(props) {
    const collapsed = ref(initialCollapsed()), viewport = ref(null);
    const items = shallowRef([]), before = ref(null), after = ref(null);
    const busy = ref(false), error = ref(''), outsideFilters = ref(false);
    const scrollTop = ref(0), height = ref(600);
    const query = computed(() => apiQueryObject());
    const start = computed(() => Math.max(0, Math.floor(scrollTop.value / ROW) - OVERSCAN));
    const visible = computed(() => items.value.slice(
      start.value, Math.ceil((scrollTop.value + height.value) / ROW) + OVERSCAN,
    ));
    let controller = null, sequence = 0, dirty = true, disposed = false;
    let resize = null, refreshTimer = null, unsubEvent = null, unsubReconcile = null;
    let retryAction = null;

    function cancel() {
      ++sequence;
      if (controller) controller.abort();
      controller = null;
      busy.value = false;
    }
    function measure() {
      if (viewport.value && !collapsed.value) height.value = viewport.value.clientHeight;
    }
    function setScroll(top) {
      if (!viewport.value) return;
      viewport.value.scrollTop = Math.max(0, top);
      scrollTop.value = viewport.value.scrollTop;
    }
    function position() {
      const index = Math.floor((viewport.value?.scrollTop || 0) / ROW);
      return { id: items.value[index]?.id, offset: (viewport.value?.scrollTop || 0) - index * ROW };
    }
    function restore(position) {
      const index = items.value.findIndex(item => item.id === position.id);
      if (index >= 0) setScroll(index * ROW + position.offset);
      return index >= 0;
    }
    function scrollToCurrent(center = false) {
      const index = items.value.findIndex(item => item.id === props.currentId);
      if (index < 0) return false;
      const top = index * ROW;
      if (center) setScroll(top - (height.value - ROW) / 2);
      else if (top < scrollTop.value) setScroll(top);
      else if (top + ROW > scrollTop.value + height.value) setScroll(top + ROW - height.value);
      return true;
    }

    async function request(extra, apply) {
      cancel();
      const token = sequence;
      controller = new AbortController();
      const signal = controller.signal;
      busy.value = true;
      error.value = '';
      try {
        const page = await api.get('/images/browse', {
          query: { ...query.value, limit: PAGE, ...extra }, signal,
        });
        if (signal.aborted || token !== sequence || disposed) return;
        await apply(page);
      } catch (exc) {
        if (signal.aborted || token !== sequence || disposed) return;
        error.value = exc.message || 'Could not load the browse list.';
      } finally {
        if (token === sequence) busy.value = false;
      }
    }

    async function loadWindow(anchorId, keepPosition = false) {
      if (collapsed.value || disposed) { dirty = true; return; }
      dirty = true; // A cancelled seek must be retried when the list is reopened.
      retryAction = () => loadWindow(anchorId, keepPosition);
      await request({ anchor_id: anchorId }, async page => {
        const saved = position();
        items.value = page.items || [];
        before.value = page.before_cursor;
        after.value = page.after_cursor;
        if (anchorId === props.currentId) outsideFilters.value = page.anchor_in_results === false;
        else if (items.value.some(item => item.id === props.currentId)) outsideFilters.value = false;
        dirty = false;
        await nextTick();
        measure();
        if (keepPosition && restore(saved)) return;
        if (!scrollToCurrent(true)) setScroll(0);
      });
    }

    async function loadMore(direction) {
      if (busy.value || collapsed.value || disposed) return;
      if (dirty) return loadWindow(position().id || props.currentId, true);
      const cursor = direction === 'before' ? before.value : after.value;
      if (!cursor) return;
      retryAction = () => loadMore(direction);
      await request({ cursor, direction }, async page => {
        // Read the live viewport AFTER the response: the user may have scrolled
        // back while a page was in flight. Preserve that row when trimming.
        const saved = position();
        const incoming = page.items || [];
        const combined = direction === 'before'
          ? incoming.concat(items.value) : items.value.concat(incoming);
        const seen = new Set();
        const merged = combined.filter(item => {
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        });
        const anchorIndex = merged.findIndex(item => item.id === saved.id);
        const lastCut = Math.max(0, merged.length - MAX_ITEMS);
        let cut = direction === 'after' ? lastCut : 0;
        if (anchorIndex >= 0) {
          const firstSafeCut = Math.max(0, Math.min(lastCut,
            anchorIndex + Math.ceil(height.value / ROW) + OVERSCAN - MAX_ITEMS));
          const lastSafeCut = Math.min(lastCut, Math.max(0, anchorIndex - OVERSCAN));
          cut = Math.max(firstSafeCut, Math.min(cut, lastSafeCut));
        }
        const kept = merged.slice(cut, cut + MAX_ITEMS);
        before.value = cut > 0 ? kept[0].cursor
          : direction === 'before' ? page.before_cursor : before.value;
        after.value = cut + kept.length < merged.length ? kept[kept.length - 1].cursor
          : direction === 'after' ? page.after_cursor : after.value;
        items.value = kept;
        await nextTick();
        restore(saved);
      });
    }

    function onScroll() {
      if (collapsed.value) return;
      scrollTop.value = viewport.value?.scrollTop || 0;
      if (busy.value || error.value || collapsed.value) return;
      if (before.value && scrollTop.value < ROW * 2) void loadMore('before');
      else if (after.value && scrollTop.value + height.value > items.value.length * ROW - ROW * 2) {
        void loadMore('after');
      }
    }
    async function locate() {
      if (collapsed.value) {
        collapsed.value = false;
        persistCollapsed();
        await nextTick();
        measure();
      }
      if (!dirty && scrollToCurrent(true)) return;
      await loadWindow(props.currentId);
    }
    function persistCollapsed() {
      try { localStorage.setItem(COLLAPSED_KEY, String(collapsed.value)); } catch { /* optional */ }
    }
    async function toggleCollapsed() {
      collapsed.value = !collapsed.value;
      persistCollapsed();
      if (collapsed.value) { cancel(); return; }
      await nextTick();
      measure();
      if (dirty || !items.value.length) await loadWindow(props.currentId);
      else setScroll(scrollTop.value);
    }
    function invalidate() {
      dirty = true;
      if (refreshTimer || collapsed.value) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (!collapsed.value) void loadWindow(position().id || props.currentId, true);
      }, 450);
    }
    function retry() { if (!busy.value && retryAction) void retryAction(); }
    function open(item) { window.location.hash = `#/image/${item.id}`; }

    watch(query, () => {
      cancel();
      items.value = [];
      before.value = after.value = null;
      outsideFilters.value = false;
      dirty = true;
      void loadWindow(props.currentId);
    }, { deep: true });
    watch(() => props.currentId, () => {
      cancel();
      outsideFilters.value = false;
      if (collapsed.value) { dirty = true; return; }
      if (dirty || !scrollToCurrent()) void loadWindow(props.currentId);
    });
    onMounted(() => {
      measure();
      resize = new ResizeObserver(measure);
      resize.observe(viewport.value);
      void loadWindow(props.currentId);
      unsubEvent = subscribeGalleryEvent(env => {
        if ([EV.UPSERTED, EV.UPDATED, EV.DELETED, EV.FOLDER_CHANGED, EV.BULK_DONE].includes(env?.type)) {
          invalidate();
        }
      });
      unsubReconcile = subscribeReconcile(invalidate);
    });
    onBeforeUnmount(() => {
      disposed = true;
      cancel();
      resize?.disconnect();
      clearTimeout(refreshTimer);
      unsubEvent?.();
      unsubReconcile?.();
    });
    return {
      collapsed, viewport, items, busy, error, outsideFilters, start, visible, ROW,
      onScroll, toggleCollapsed, locate, retry, open, formatDuration,
    };
  },
  template: `
    <aside class="mb" :class="{ 'mb--collapsed': collapsed }" aria-label="Media browser">
      <div class="mb-panel">
        <header class="mb-head">
          <IconButton :icon="collapsed ? 'chevronRight' : 'chevronLeft'"
            :title="collapsed ? 'Show browse list' : 'Collapse browse list'"
            :aria-label="collapsed ? 'Show browse list' : 'Collapse browse list'"
            :aria-expanded="!collapsed" aria-controls="media-browser-list" @click="toggleCollapsed" />
          <h3 v-if="!collapsed">Browse</h3>
          <IconButton icon="locate" title="Locate current image / video" aria-label="Locate current item"
            :disabled="busy" @click="locate" />
        </header>
        <div v-show="!collapsed" class="mb-content">
          <p class="mb-caption" role="status">{{ busy ? 'Loading…' : 'Same filters & order as grid' }}</p>
          <p v-if="outsideFilters" class="mb-notice">Current item is outside these filters.</p>
          <div v-if="error" class="mb-error" role="alert">
            {{ error }} <button type="button" @click="retry">Retry</button>
          </div>
          <div id="media-browser-list" ref="viewport" class="mb-scroll" @scroll.passive="onScroll"
               :aria-busy="busy" tabindex="0" aria-label="Browse filtered images and videos">
            <div v-if="items.length" class="mb-spacer" :style="{ height: items.length * ROW + 'px' }" role="list">
              <div class="mb-window" :style="{ transform: 'translateY(' + start * ROW + 'px)' }">
                <div v-for="item in visible" :key="item.id" class="mb-row" role="listitem">
                  <button type="button" class="mb-item" :class="{ 'mb-item--current': item.id === currentId }"
                          :data-id="item.id" :aria-current="item.id === currentId ? 'true' : undefined"
                          :title="item.relative_path || item.filename" @click="open(item)">
                    <span class="mb-thumb">
                      <img :src="item.thumb_url" alt="" loading="lazy" decoding="async" width="80" height="68" />
                      <span v-if="item.media_kind === 'video'" class="mb-duration">▶ {{ formatDuration(item.duration_ms) }}</span>
                    </span>
                    <span class="mb-label">
                      <span class="mb-filename">{{ item.filename }}</span>
                      <span class="mb-kind">{{ item.media_kind === 'video' ? 'Video' : 'Image' }}<span v-if="item.favorite" class="mb-star"> ★</span></span>
                    </span>
                  </button>
                </div>
              </div>
            </div>
            <p v-else-if="!busy && !error" class="mb-empty">No matching images or videos.</p>
          </div>
        </div>
      </div>
    </aside>
  `,
});
