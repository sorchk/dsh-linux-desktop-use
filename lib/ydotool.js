/**
 * Wayland input backend (KDE Plasma): ydotool through the ydotoold uinput daemon.
 *
 * - Pointer: ydotool only emits relative motion (subject to libinput
 *   acceleration), so moves are closed-loop: emit, read the real cursor
 *   position back from KWin, correct, up to a few rounds.
 * - Keys: xdotool-style combos ("ctrl+s", "Return", "alt+F4") are mapped to
 *   Linux input keycodes.
 * - Text: ASCII is typed with `ydotool type`; anything else goes through the
 *   Klipper clipboard + ctrl+v (ydotool cannot synthesise non-keymap chars).
 *
 * Coordinates are physical pixels, like screenshots; KWin works in logical px.
 */
import { existsSync } from 'node:fs'
import { exec, findBinary } from './x11.js'
import { runKwinScript } from './kwin.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function ydotoolSocket(env = process.env) {
  return env.YDOTOOL_SOCKET || `${env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`}/.ydotool_socket`
}

function ydo(env) {
  const bin = findBinary('ydotool', env)
  if (!bin) throw new Error('KDE Wayland 下的鼠标键盘工具需要 ydotool（sudo apt install ydotool）')
  const socket = ydotoolSocket(env)
  if (!existsSync(socket)) {
    throw new Error(`ydotoold 未运行（找不到 ${socket}）；启动：systemctl --user start dsh-ydotoold`)
  }
  return { bin, env: { ...env, YDOTOOL_SOCKET: socket } }
}

async function run(env, args, timeoutMs) {
  const y = ydo(env)
  return exec(y.bin, args, { env: y.env, timeoutMs })
}

/** Cursor position (physical px) and the output scale. */
export async function kwinCursor(env, opts) {
  return runKwinScript(env, `
const dpr=(workspace.screens[0]&&workspace.screens[0].devicePixelRatio)||1;
const p=workspace.cursorPos;emit({x:Math.round(p.x*dpr),y:Math.round(p.y*dpr),dpr:dpr});`, opts)
}

export async function ydoPointerLocation(env, { timeoutMs = 20000 } = {}) {
  const c = await kwinCursor(env, { timeoutMs })
  return { x: c.x, y: c.y, screen: 0 }
}

let flatDevice = ''
/**
 * Give the ydotoold virtual pointer a flat, zero-acceleration profile in KWin so
 * one relative unit equals one logical pixel. Only touches that device; the
 * device sysName changes whenever ydotoold restarts, so re-check by name.
 */
async function ensureFlatPointer(env, timeoutMs) {
  const busctl = findBinary('busctl', env)
  if (!busctl) return
  const I = 'org.kde.KWin.InputDevice'
  try {
    const { text } = await exec(busctl, ['--user', 'get-property', 'org.kde.KWin', '/org/kde/KWin/InputDevice', 'org.kde.KWin.InputDeviceManager', 'devicesSysNames'], { env, timeoutMs })
    const names = [...text.matchAll(/"([^"]+)"/g)].map(m => m[1])
    if (flatDevice && names.includes(flatDevice)) return
    for (const sys of names) {
      const path = `/org/kde/KWin/InputDevice/${sys}`
      const { text: n } = await exec(busctl, ['--user', 'get-property', 'org.kde.KWin', path, I, 'name'], { env, timeoutMs }).catch(() => ({ text: '' }))
      if (!/ydotoold virtual device/.test(n)) continue
      await exec(busctl, ['--user', 'set-property', 'org.kde.KWin', path, I, 'pointerAccelerationProfileFlat', 'b', 'true'], { env, timeoutMs })
      await exec(busctl, ['--user', 'set-property', 'org.kde.KWin', path, I, 'pointerAccelerationProfileAdaptive', 'b', 'false'], { env, timeoutMs }).catch(() => {})
      await exec(busctl, ['--user', 'set-property', 'org.kde.KWin', path, I, 'pointerAcceleration', 'd', '0'], { env, timeoutMs })
      flatDevice = sys
      return
    }
  } catch {
    // best effort: the closed loop still converges with acceleration on
  }
}

/**
 * Wait until the user stops moving the pointer. Returns the settled position.
 * Throws after `maxWaitMs` so a busy user never gets their cursor taken over.
 */
export async function waitForPointerIdle(env, { timeoutMs = 20000, idleMs = 500, maxWaitMs = 10000, pollMs = 120 } = {}) {
  const start = Date.now()
  let last = await kwinCursor(env, { timeoutMs })
  let stillSince = Date.now()
  let moved = false
  while (Date.now() - stillSince < idleMs) {
    if (Date.now() - start > maxWaitMs) {
      throw new Error(`用户正在使用鼠标（已等待 ${Math.round(maxWaitMs / 1000)} 秒仍未停下），为免抢光标已放弃本次操作；稍后重试。`)
    }
    await sleep(pollMs)
    const now = await kwinCursor(env, { timeoutMs })
    if (Math.abs(now.x - last.x) > 2 || Math.abs(now.y - last.y) > 2) {
      stillSince = Date.now()
      moved = true
    }
    last = now
    // nobody touched it during the first poll: no need to wait the full idle window
    if (!moved && Date.now() - start >= pollMs) break
  }
  return { ...last, waitedMs: Date.now() - start, userWasMoving: moved }
}

const yieldEnabled = env => env.DSH_LINUX_YIELD_TO_USER !== '0'

/** Move to an absolute physical-pixel position, closed loop. */
export async function ydoMoveMouse(env, x, y, { timeoutMs = 20000, tolerance = 3, rounds = 6 } = {}) {
  await ensureFlatPointer(env, timeoutMs)
  let cur = yieldEnabled(env) ? await waitForPointerIdle(env, { timeoutMs }) : await kwinCursor(env, { timeoutMs })
  let lastErr = Infinity
  for (let i = 0; i < rounds; i += 1) {
    const dx = Math.round(x) - cur.x
    const dy = Math.round(y) - cur.y
    if (Math.abs(dx) <= tolerance && Math.abs(dy) <= tolerance) return cur
    // flat profile ⇒ the error should shrink every round; growing error means the user is moving too
    const err = Math.hypot(dx, dy)
    if (yieldEnabled(env) && i > 0 && err > lastErr + 20) {
      cur = await waitForPointerIdle(env, { timeoutMs })
      lastErr = Infinity
      continue
    }
    lastErr = err
    // flat profile: one relative unit = one logical px
    const k = 1
    await run(env, ['mousemove', '-x', String(Math.round((dx / cur.dpr) * k) || Math.sign(dx)), '-y', String(Math.round((dy / cur.dpr) * k) || Math.sign(dy))], timeoutMs)
    await sleep(25)
    cur = await kwinCursor(env, { timeoutMs })
  }
  if (Math.abs(Math.round(x) - cur.x) > tolerance * 3 || Math.abs(Math.round(y) - cur.y) > tolerance * 3) {
    throw new Error(`鼠标未能精确到达 (${x},${y})，当前在 (${cur.x},${cur.y})`)
  }
  return cur
}

// xdotool button number -> ydotool 1.x click code (down|up = 0xC0 | button)
const BUTTON = { 1: 0x00, 2: 0x02, 3: 0x01, 8: 0x03, 9: 0x04 }

function buttonCode(button) {
  const b = BUTTON[Number(button)]
  if (b === undefined) throw new Error(`不支持的鼠标按键：${button}`)
  return b
}

export async function ydoClick(env, button, clicks = 1, { timeoutMs = 20000 } = {}) {
  const code = (0xC0 | buttonCode(button)).toString(16)
  const args = ['click']
  if (clicks > 1) args.push('-r', String(clicks), '-D', '80')
  args.push(`0x${code}`)
  await run(env, args, timeoutMs)
}

export async function ydoDrag(env, fromX, fromY, toX, toY, button = 1, { timeoutMs = 20000 } = {}) {
  const b = buttonCode(button)
  await ydoMoveMouse(env, fromX, fromY, { timeoutMs })
  await run(env, ['click', `0x${(0x40 | b).toString(16)}`], timeoutMs)
  try {
    await sleep(60)
    await ydoMoveMouse(env, toX, toY, { timeoutMs })
    await sleep(60)
  } finally {
    await run(env, ['click', `0x${(0x80 | b).toString(16)}`], timeoutMs)
  }
}

export async function ydoScroll(env, direction, amount = 3, { timeoutMs = 20000 } = {}) {
  const n = Math.max(1, Math.round(amount))
  const step = { up: [0, 1], down: [0, -1], left: [-1, 0], right: [1, 0] }[direction]
  if (!step) throw new Error(`未知的滚动方向：${direction}`)
  for (let i = 0; i < n; i += 1) {
    await run(env, ['mousemove', '-w', '-x', String(step[0]), '-y', String(step[1])], timeoutMs)
  }
}

// Linux input-event-codes.h
const KEY = {
  esc: 1, escape: 1, minus: 12, equal: 13, backspace: 14, tab: 15, return: 28, enter: 28, kp_enter: 96,
  ctrl: 29, control: 29, control_l: 29, ctrl_l: 29, control_r: 97, ctrl_r: 97,
  shift: 42, shift_l: 42, shift_r: 54, alt: 56, alt_l: 56, alt_r: 100, altgr: 100, iso_level3_shift: 100,
  super: 125, super_l: 125, super_r: 126, meta: 125, win: 125, cmd: 125, hyper: 125,
  space: 57, capslock: 58, caps_lock: 58, bracketleft: 26, bracketright: 27, semicolon: 39, apostrophe: 40,
  grave: 41, backslash: 43, comma: 51, period: 52, slash: 53, print: 99, sys_req: 99,
  home: 102, up: 103, prior: 104, page_up: 104, pageup: 104, left: 105, right: 106, end: 107, down: 108,
  next: 109, page_down: 109, pagedown: 109, insert: 110, delete: 111, menu: 139,
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64, f7: 65, f8: 66, f9: 67, f10: 68, f11: 87, f12: 88,
}
const ROW = { 1: 2, 2: 3, 3: 4, 4: 5, 5: 6, 6: 7, 7: 8, 8: 9, 9: 10, 0: 11 }
const LETTERS = 'qwertyuiop|asdfghjkl|zxcvbnm'
const LETTER_START = [16, 30, 44]
LETTERS.split('|').forEach((row, r) => [...row].forEach((ch, i) => { KEY[ch] = LETTER_START[r] + i }))
for (const [d, c] of Object.entries(ROW)) KEY[d] = c
// symbol aliases as xdotool keysyms or bare characters
Object.assign(KEY, { '-': 12, '=': 13, '[': 26, ']': 27, ';': 39, "'": 40, '`': 41, '\\': 43, ',': 51, '.': 52, '/': 53 })

function keycode(name) {
  const k = String(name).trim()
  const code = KEY[k.toLowerCase()] ?? KEY[k]
  if (code === undefined) throw new Error(`ydotool 不认识的按键名：${name}`)
  return code
}

/**
 * Translate xdotool-style key input into ydotool `key` event sequences.
 * "ctrl+s Return" → [["29:1","31:1","31:0","29:0"], ["28:1","28:0"]]
 * Pure; throws on an unknown key name.
 */
export function keySequences(keys) {
  return String(keys).trim().split(/\s+/).filter(Boolean).map(combo => {
    const codes = combo.split('+').filter(Boolean).map(keycode)
    return [...codes.map(c => `${c}:1`), ...[...codes].reverse().map(c => `${c}:0`)]
  })
}

/** Send one or more space-separated combos, e.g. "ctrl+shift+t" or "Return Return". */
export async function ydoPressKey(env, keys, { timeoutMs = 20000 } = {}) {
  for (const seq of keySequences(keys)) {
    await run(env, ['key', '-d', '20', ...seq], timeoutMs)
  }
}

async function klipperSet(env, text, timeoutMs) {
  const q = findBinary('qdbus6', env) ?? findBinary('qdbus', env)
  if (!q) throw new Error('输入非 ASCII 文本需要 qdbus6 + Klipper 剪贴板')
  await exec(q, ['org.kde.klipper', '/klipper', 'org.kde.klipper.klipper.setClipboardContents', text], { env, timeoutMs })
}

async function klipperGet(env, timeoutMs) {
  const q = findBinary('qdbus6', env) ?? findBinary('qdbus', env)
  if (!q) return null
  try {
    const { stdout } = await exec(q, ['org.kde.klipper', '/klipper', 'org.kde.klipper.klipper.getClipboardContents'], { env, timeoutMs })
    return stdout.toString('utf8').replace(/\n$/, '')
  } catch {
    return null
  }
}

/** Type literal text. Non-ASCII runs are pasted via the clipboard (ctrl+v). */
export async function ydoTypeText(env, text, { timeoutMs = 20000 } = {}) {
  const runs = String(text).match(/[\x20-\x7e\n\t]+|[^\x20-\x7e\n\t]+/g) ?? []
  for (const chunk of runs) {
    if (/^[\x20-\x7e\n\t]+$/.test(chunk)) {
      await run(env, ['type', '-d', '12', '-H', '12', '--', chunk], timeoutMs)
    } else {
      // 借剪贴板粘贴，完事后还原用户原来的剪贴板内容。
      const saved = await klipperGet(env, timeoutMs)
      await klipperSet(env, chunk, timeoutMs)
      await sleep(80)
      await ydoPressKey(env, 'ctrl+v', { timeoutMs })
      await sleep(150)
      if (saved !== null) await klipperSet(env, saved, timeoutMs).catch(() => {})
    }
  }
}
