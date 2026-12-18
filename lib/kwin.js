/**
 * KDE Plasma (KWin) Wayland backend.
 *
 * Under a native Wayland session the X11 tools only see XWayland clients:
 * wmctrl/xdotool miss every native Wayland window and ffmpeg x11grab returns a
 * black frame. This module replaces them on KDE Wayland:
 *   - screenshots: `spectacle -b -n -f -o <file>` (KWin's own capture path)
 *   - windows: a throw-away KWin script loaded over D-Bus (org.kde.KWin
 *     /Scripting); the script print()s one marked JSON line which KWin forwards
 *     to the user journal, where we read it back.
 *
 * Geometry returned here is in physical pixels (KWin logical × devicePixelRatio),
 * the same space as the spectacle screenshot and as XWayland/xrandr.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exec, findBinary } from './x11.js'

/** True when running inside a KDE Plasma Wayland session. */
export function isKdeWayland(env = process.env) {
  if (env.DSH_LINUX_FORCE_X11 === '1') return false
  const wayland = env.XDG_SESSION_TYPE === 'wayland' || Boolean(env.WAYLAND_DISPLAY)
  const kde = /KDE/i.test(String(env.XDG_CURRENT_DESKTOP ?? '')) || env.KDE_FULL_SESSION === 'true'
  return wayland && kde
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function qdbus(env) {
  const bin = findBinary('qdbus6', env) ?? findBinary('qdbus', env)
  if (!bin) throw new Error('KDE Wayland 后端需要 qdbus6（qt6-tools 的 qdbus）')
  return bin
}

/**
 * Run a KWin script body and return the value it hands to `emit(value)`.
 * @param {object} env child-process environment.
 * @param {string} body JavaScript run inside KWin; call emit(x) exactly once.
 */
export async function runKwinScript(env, body, { timeoutMs = 20000 } = {}) {
  const bin = qdbus(env)
  const journalctl = findBinary('journalctl', env)
  if (!journalctl) throw new Error('KDE Wayland 后端需要 journalctl 读取 KWin 脚本输出')
  const tag = `dshkw${randomUUID().replace(/-/g, '')}`
  const marker = `${tag}:`
  const file = join(tmpdir(), `${tag}.js`)
  writeFileSync(file, `(function(){const emit=v=>print(${JSON.stringify(marker)}+JSON.stringify(v));\ntry{${body}\n}catch(e){emit({__error:String(e)})}})();\n`)
  const since = `@${Math.floor(Date.now() / 1000) - 1}`
  try {
    const { text } = await exec(bin, ['org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.loadScript', file, tag], { env, timeoutMs })
    const id = text.trim()
    if (!/^-?\d+$/.test(id) || Number(id) < 0) throw new Error(`KWin 拒绝加载脚本（返回 ${id || '空'}）`)
    try {
      // 不按 id 去 run：KWin 用"当前脚本数"当新 id，并发时卸载一个再加载会撞上
      // 仍在用的 id，导致某个脚本永远不执行。start() 会运行所有尚未启动的脚本，每个只跑一次。
      await exec(bin, ['org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.start'], { env, timeoutMs })
      const deadline = Date.now() + Math.min(timeoutMs, 10000)
      while (Date.now() < deadline) {
        await sleep(80)
        const { text: log } = await exec(journalctl, ['--user', '--since', since, '-o', 'cat', '--no-pager', '-g', tag], { env, timeoutMs }).catch(() => ({ text: '' }))
        const line = log.split('\n').find(l => l.includes(marker))
        if (line) {
          const value = JSON.parse(line.slice(line.indexOf(marker) + marker.length))
          if (value && typeof value === 'object' && '__error' in value) throw new Error(`KWin 脚本出错：${value.__error}`)
          return value
        }
      }
      throw new Error('KWin 脚本没有在 10 秒内返回结果（检查 journalctl --user 是否可读）')
    } finally {
      await exec(bin, ['org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting.unloadScript', tag], { env, timeoutMs }).catch(() => {})
    }
  } finally {
    rmSync(file, { force: true })
  }
}

const COLLECT = `
const dpr=(workspace.screens[0]&&workspace.screens[0].devicePixelRatio)||1;
const px=v=>Math.round(v*dpr);
const info=w=>{const g=w.frameGeometry;return{id:w.internalId.toString(),pid:w.pid,title:w.caption,
  wmClass:(w.resourceName||'')+'.'+(w.resourceClass||''),x:px(g.x),y:px(g.y),width:px(g.width),height:px(g.height),
  desktop:(w.onAllDesktops||!w.desktops||!w.desktops.length)?-1:w.desktops[0].x11DesktopNumber-1,
  minimized:!!w.minimized,maximized:false,wayland:!w.x11}};
const find=id=>workspace.windowList().find(w=>w.internalId.toString().toLowerCase()===String(id).toLowerCase());
`

/** All normal/dialog windows, physical-pixel geometry. */
export async function kwinListWindows(env, opts) {
  const list = await runKwinScript(env, `${COLLECT}
emit(workspace.windowList().filter(w=>(w.normalWindow||w.dialog)&&!w.skipTaskbar).map(info));`, opts)
  return list.map(w => ({ ...w, id: String(w.id) }))
}

/** Focused window, or an empty record when the desktop/panel has focus. */
export async function kwinActiveWindow(env, opts) {
  const w = await runKwinScript(env, `${COLLECT}
const a=workspace.activeWindow;emit(a?info(a):null);`, opts)
  return w ?? { id: '', title: '', x: 0, y: 0, width: 0, height: 0 }
}

/** Geometry of one window id ({uuid}). */
export async function kwinWindowGeometry(env, windowId, opts) {
  const w = await runKwinScript(env, `${COLLECT}
const w=find(${JSON.stringify(windowId)});emit(w?info(w):null);`, opts)
  if (!w) throw new Error(`找不到窗口 ${windowId}`)
  return { x: w.x, y: w.y, width: w.width, height: w.height }
}

/** Un-minimize, raise and focus a window. */
export async function kwinActivateWindow(env, windowId, opts) {
  const ok = await runKwinScript(env, `${COLLECT}
const w=find(${JSON.stringify(windowId)});if(w){w.minimized=false;workspace.activeWindow=w;}emit(!!w);`, opts)
  if (!ok) throw new Error(`找不到窗口 ${windowId}`)
  return 'kwin'
}

/** Move/resize a window; frame is in physical pixels. */
export async function kwinSetWindowFrame(env, windowId, frame = {}, opts) {
  const f = JSON.stringify({
    x: Number.isFinite(frame.x) ? frame.x : null,
    y: Number.isFinite(frame.y) ? frame.y : null,
    width: Number.isFinite(frame.width) ? frame.width : null,
    height: Number.isFinite(frame.height) ? frame.height : null,
  })
  const r = await runKwinScript(env, `${COLLECT}
const w=find(${JSON.stringify(windowId)});if(!w){emit(null);}else{
const before=info(w);const f=${f};const g=w.frameGeometry;let un=false;
if(w.maximizable&&(g.width>=workspace.clientArea(KWin.MaximizeArea,w).width-1)){w.setMaximize(false,false);un=true;}
const c=w.frameGeometry;
w.frameGeometry={x:f.x===null?c.x:f.x/dpr,y:f.y===null?c.y:f.y/dpr,width:f.width===null?c.width:f.width/dpr,height:f.height===null?c.height:f.height/dpr};
emit({before:before,after:info(w),unmaximized:un});}`, opts)
  if (!r) throw new Error(`找不到窗口 ${windowId}`)
  const pick = w => ({ x: w.x, y: w.y, width: w.width, height: w.height })
  // KWin 异步应用几何变化：脚本里立刻读到的仍是旧值，稍后再读一次。
  await sleep(150)
  let after = pick(r.after)
  try { after = await kwinWindowGeometry(env, windowId, opts) } catch { /* keep script value */ }
  return { before: pick(r.before), after, unmaximized: r.unmaximized }
}

/** Full-screen capture via spectacle, optionally cropped (physical pixels). */
export async function spectacleCapture(env, { region, timeoutMs = 20000 } = {}) {
  const spectacle = findBinary('spectacle', env)
  if (!spectacle) throw new Error('KDE Wayland 截图需要 spectacle')
  const file = join(tmpdir(), `dsh-linux-shot-${process.pid}-${Date.now()}.png`)
  try {
    await exec(spectacle, ['-b', '-n', '-f', '-o', file], { env, timeoutMs })
    let data = readFileSync(file)
    if (data.length === 0) throw new Error('spectacle 返回空文件')
    if (region) {
      const ffmpeg = findBinary('ffmpeg', env)
      if (!ffmpeg) throw new Error('区域截图需要 ffmpeg 裁剪')
      const x = Math.max(0, Math.round(region.x))
      const y = Math.max(0, Math.round(region.y))
      const { stdout } = await exec(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-i', file,
        // 窗口可能部分在屏幕外：宽高夹到图像边界内。
        '-vf', `crop=w='min(${Math.round(region.width)},iw-${x})':h='min(${Math.round(region.height)},ih-${y})':x=${x}:y=${y}`,
        '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-',
      ], { env, timeoutMs })
      data = stdout
    }
    return { data, tool: 'spectacle' }
  } finally {
    rmSync(file, { force: true })
  }
}

/**
 * Capture one window as it looks unobstructed: temporarily keep-above (and
 * un-minimize if needed) without changing focus, capture, then restore the
 * window's previous state and the previously focused window.
 */
export async function kwinCaptureWindow(env, windowId, { timeoutMs = 20000 } = {}) {
  const opts = { timeoutMs }
  const id = JSON.stringify(windowId)
  const prep = await runKwinScript(env, `${COLLECT}
const w=find(${id});if(!w){emit(null);}else{
const st={keepAbove:!!w.keepAbove,minimized:!!w.minimized,active:workspace.activeWindow?workspace.activeWindow.internalId.toString():''};
if(w.minimized)w.minimized=false;w.keepAbove=true;emit(st);}`, opts)
  if (!prep) throw new Error(`找不到窗口 ${windowId}`)
  try {
    await sleep(prep.minimized ? 450 : 200) // let restore animation / repaint settle
    const g = await kwinWindowGeometry(env, windowId, opts)
    return { ...(await spectacleCapture(env, { region: g, timeoutMs })), region: g }
  } finally {
    await runKwinScript(env, `${COLLECT}
const w=find(${id});if(w){w.keepAbove=${prep.keepAbove};if(${prep.minimized})w.minimized=true;}
const a=find(${JSON.stringify(prep.active)});if(a&&workspace.activeWindow!==a)workspace.activeWindow=a;emit(1);`, opts).catch(() => {})
  }
}

/** Normal windows with their client-area geometry (logical px) and the output scale. */
export async function kwinClientWindows(env, opts) {
  return runKwinScript(env, `
const dpr=(workspace.screens[0]&&workspace.screens[0].devicePixelRatio)||1;
emit(workspace.windowList().filter(w=>w.normalWindow||w.dialog).map(w=>{const c=w.clientGeometry||w.frameGeometry;
  return {id:w.internalId.toString(),pid:w.pid,title:w.caption,x11:!!w.x11,dpr:dpr,client:{x:c.x,y:c.y,width:c.width,height:c.height}}}));`, opts)
}

const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * Pick the KWin window an AT-SPI top-level frame belongs to: same pid, same
 * (whitespace-normalised) title; otherwise the largest window of that pid.
 */
function windowForFrame(windows, pid, frameName) {
  const mine = windows.filter(w => w.pid === pid)
  if (mine.length === 0) return null
  const want = norm(frameName)
  return mine.find(w => want && norm(w.title) === want)
    ?? mine.find(w => want && (norm(w.title).includes(want) || want.includes(norm(w.title))))
    ?? mine.slice().sort((a, b) => b.client.width * b.client.height - a.client.width * a.client.height)[0]
}

/**
 * Native Wayland clients report AT-SPI extents relative to their own surface,
 * in logical px (they cannot know their global position). Convert every box in
 * an atspi.py response (op tree / find) to absolute physical screen px, the
 * space screenshots and the mouse tools use. XWayland clients already report
 * global coordinates and are left alone. Mutates `payload`.
 *
 * Client-side-decorated apps (e.g. Chrome) draw a shadow margin around their
 * surface, so their frame box is larger than KWin's client area; that margin is
 * taken off symmetrically.
 */
export async function mapA11yBoxes(env, payload, opts) {
  if (!payload || typeof payload !== 'object') return payload
  if (!Array.isArray(payload.apps) && !Array.isArray(payload.matches)) return payload
  return applyA11yBoxMapping(payload, await kwinClientWindows(env, opts))
}

/** Pure part of mapA11yBoxes: `windows` as returned by kwinClientWindows. */
export function applyA11yBoxMapping(payload, windows) {
  const hasTree = Array.isArray(payload.apps)
  const hasMatches = Array.isArray(payload.matches)
  const convert = (box, win, margin) => {
    if (!box || !win || win.x11) return box
    const d = win.dpr
    return {
      x: Math.round((win.client.x + box.x - margin.x) * d),
      y: Math.round((win.client.y + box.y - margin.y) * d),
      width: Math.round(box.width * d),
      height: Math.round(box.height * d),
    }
  }
  const marginOf = (frameBox, win) => frameBox && win
    ? { x: Math.max(0, (frameBox.width - win.client.width) / 2), y: Math.max(0, (frameBox.height - win.client.height) / 2) }
    : { x: 0, y: 0 }

  if (hasTree) {
    for (const app of payload.apps) {
      for (const root of [].concat(app.nodes ?? [])) {
        const frames = root.role === 'application' ? (root.children ?? []) : [root]
        for (const frame of frames) {
          const win = windowForFrame(windows, app.pid, frame.name)
          const margin = marginOf(frame.box, win)
          const stack = [frame]
          while (stack.length) {
            const node = stack.pop()
            node.box = convert(node.box, win, margin)
            for (const child of node.children ?? []) stack.push(child)
          }
        }
      }
    }
  }
  if (hasMatches) {
    for (const match of payload.matches) {
      const win = windowForFrame(windows, match.pid, match.frame)
      // find results carry no frame box; CSD margin is only corrected in tree results
      match.box = convert(match.box, win, { x: 0, y: 0 })
    }
  }
  payload.coordinateSpace = 'screen'
  return payload
}
