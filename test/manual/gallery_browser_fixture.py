"""Read-only Gallery SPA/routes against 2,000 synthetic rows in a TEMP database.

Run with the dev Python (aiohttp, Pillow, imageio_ffmpeg); the paired browser
check refuses any unmarked server.
No Gallery startup, indexer, user DB, filesystem roots or persistent instance.
"""
from __future__ import annotations

import argparse
import asyncio
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from aiohttp import web
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from gallery import db, routes  # noqa: E402


def seed(path: Path):
    conn = db.connect_write(path)
    db.migrate(conn)
    conn.execute("INSERT INTO folder(id,path,kind,display_name,removable) VALUES(1,?,'output','Fixture',0)", (str(path.parent),))
    conn.executemany(
        "INSERT INTO image(id,path,folder_id,relative_path,filename,filename_lc,ext,created_at,"
        "file_size,media_kind,duration_ms,fps,width,height,favorite,positive_prompt,mtime_ns) "
        "VALUES(?,?,1,?,?,?,?,?,?,?,?,?,480,320,?,?,?)",
        [(i, str(path.parent / f'sample_{i:04}.png'), f'set_{i // 100}/sample_{i:04}',
          f'sample_{i:04}.mp4' if i % 3 == 0 else f'sample_{i:04}.png',
          f'sample_{i:04}.mp4' if i % 3 == 0 else f'sample_{i:04}.png',
          'mp4' if i % 3 == 0 else 'png', 1700000000 + i, i * 100,
          'video' if i % 3 == 0 else 'image', 1000 if i % 3 == 0 else None,
          12 if i % 3 == 0 else None, int(i % 2 == 0), 'synthetic fixture landscape', i * 1000)
         for i in range(1, 2001)],
    )
    conn.commit()
    conn.close()


async def serve(port: int):
    with tempfile.TemporaryDirectory(prefix='xyz-gallery-browser-') as temp:
        scratch = Path(temp)
        path = scratch / 'gallery.sqlite'
        seed(path)
        routes.DB_PATH = path
        import imageio_ffmpeg
        clip = scratch / 'fixture.mp4'
        subprocess.run([
            imageio_ffmpeg.get_ffmpeg_exe(), '-v', 'error', '-f', 'lavfi', '-i',
            'color=c=0x426b83:s=480x320:r=12:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', str(clip),
        ], check=True, creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == 'win32' else 0)
        posters = {}
        for i in range(12):
            image = Image.new('RGB', (480, 320), (36 + i * 10, 68 + i * 6, 94 + i * 5))
            draw = ImageDraw.Draw(image)
            draw.ellipse((200 - i * 8, 35, 450 - i * 8, 285), fill=(100 + i * 8, 143, 155))
            draw.polygon([(0, 320), (170, 150 + i * 4), (350, 320)], fill=(26, 52, 70))
            draw.text((18, 18), 'GALLERY / SYNTHETIC FIXTURE', fill='white')
            buf = io.BytesIO()
            image.save(buf, format='PNG')
            posters[i] = buf.getvalue()

        async def spa(request):
            response = await routes._serve_spa(request)
            return web.Response(text=response.text.replace('<title>XYZ Image Gallery</title>',
                '<title>XYZ Gallery isolated browser fixture</title>'), content_type='text/html')

        async def media(request):
            image_id = int(request.match_info['id'])
            if request.path.startswith('/xyz/gallery/raw/') and image_id % 3 == 0:
                return web.FileResponse(clip)
            return web.Response(body=posters[image_id % 12], content_type='image/png')

        async def marker(_request):
            return web.json_response({'isolated_gallery_fixture': True, 'items': 2000})

        sockets = set()

        async def websocket(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            sockets.add(ws)
            try:
                async for _ in ws:
                    pass
            finally:
                sockets.discard(ws)
            return ws

        async def event(request):
            data = await request.json()
            # Only synthetic rows in this process's TEMP database can be edited.
            conn = db.connect_write(path)
            conn.execute('UPDATE image SET favorite=? WHERE id=?', (int(data['favorite']), int(data['image_id'])))
            conn.commit()
            conn.close()
            for ws in tuple(sockets):
                await ws.send_json({'type': 'image.updated', 'ts': 1, 'data': data})
            return web.json_response({'ok': True})

        async def empty(_request):
            return web.json_response({})

        app = web.Application()
        app.router.add_get('/_gallery_fixture', marker)
        app.router.add_post('/_gallery_fixture/event', event)
        app.router.add_get('/xyz/gallery', spa)
        app.router.add_get('/xyz/gallery/static/{tail:.*}', routes._serve_static)
        app.router.add_get('/xyz/gallery/images', routes._list_images)
        app.router.add_get('/xyz/gallery/images/count', routes._images_count)
        app.router.add_get('/xyz/gallery/images/browse', routes._browse_images)
        app.router.add_get(r'/xyz/gallery/image/{id:\d+}', routes._get_image)
        app.router.add_get(r'/xyz/gallery/image/{id:\d+}/neighbors', routes._image_neighbors)
        app.router.add_get(r'/xyz/gallery/thumb/{id:\d+}', media)
        app.router.add_get(r'/xyz/gallery/raw/{id:\d+}', media)
        app.router.add_get('/xyz/gallery/folders', routes._get_folders)
        app.router.add_get('/xyz/gallery/vocab/models', routes._get_vocab_models)
        app.router.add_get('/xyz/gallery/ws', websocket)
        for endpoint in ['preferences', 'jobs/active', 'index/status']:
            app.router.add_get('/xyz/gallery/' + endpoint, empty)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, '127.0.0.1', port)
        await site.start()
        bound = site._server.sockets[0].getsockname()[1]
        print(json.dumps({'base_url': f'http://127.0.0.1:{bound}', 'scratch': temp}), flush=True)
        try:
            await asyncio.Event().wait()
        finally:
            await runner.cleanup()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=0)
    args = parser.parse_args()
    try:
        asyncio.run(serve(args.port))
    except KeyboardInterrupt:
        pass
