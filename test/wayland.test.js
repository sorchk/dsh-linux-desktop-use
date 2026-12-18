import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isKdeWayland } from '../lib/kwin.js'
import { keySequences } from '../lib/ydotool.js'
import { dependenciesFor, dependencyById, isKdeWaylandEnv, DEPENDENCIES, KDE_WAYLAND_DEPENDENCIES } from '../lib/dependencies.js'

const KDE_WL = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'KDE' }

test('isKdeWayland 只在 KDE + Wayland 会话为真', () => {
  assert.equal(isKdeWayland(KDE_WL), true)
  assert.equal(isKdeWayland({ ...KDE_WL, XDG_CURRENT_DESKTOP: 'GNOME' }), false)
  assert.equal(isKdeWayland({ XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'KDE' }), false)
  assert.equal(isKdeWayland({ ...KDE_WL, DSH_LINUX_FORCE_X11: '1' }), false)
  // dependencies.js 里的纯函数版本必须与之一致
  for (const env of [KDE_WL, { XDG_SESSION_TYPE: 'x11' }, { ...KDE_WL, DSH_LINUX_FORCE_X11: '1' }]) {
    assert.equal(isKdeWaylandEnv(env), isKdeWayland(env))
  }
})

test('keySequences 把 xdotool 风格组合键翻成 Linux 键码序列', () => {
  assert.deepEqual(keySequences('ctrl+s'), [['29:1', '31:1', '31:0', '29:0']])
  assert.deepEqual(keySequences('Return'), [['28:1', '28:0']])
  assert.deepEqual(keySequences('alt+F4'), [['56:1', '62:1', '62:0', '56:0']])
  assert.deepEqual(keySequences('ctrl+shift+t'), [['29:1', '42:1', '20:1', '20:0', '42:0', '29:0']])
  assert.deepEqual(keySequences('super'), [['125:1', '125:0']])
  assert.deepEqual(keySequences('Home shift+End'), [['102:1', '102:0'], ['42:1', '107:1', '107:0', '42:0']])
  assert.deepEqual(keySequences('ctrl+1'), [['29:1', '2:1', '2:0', '29:0']])
  assert.throws(() => keySequences('ctrl+nosuchkey'), /不认识的按键名/)
})

test('dependenciesFor 按会话选择依赖清单', () => {
  assert.equal(dependenciesFor(KDE_WL), KDE_WAYLAND_DEPENDENCIES)
  assert.equal(dependenciesFor({ XDG_SESSION_TYPE: 'x11' }), DEPENDENCIES)
  const ids = KDE_WAYLAND_DEPENDENCIES.map(entry => entry.id)
  for (const id of ['spectacle', 'qdbus6', 'ydotool']) assert.ok(ids.includes(id), id)
  for (const id of ['xdotool', 'wmctrl', 'scrot']) assert.ok(!ids.includes(id), id)
  // 安装器只认目录 id：Wayland 清单里的条目也要能查到
  assert.equal(dependencyById('ydotool')?.packages[0], 'ydotool')
  assert.equal(dependencyById('xdotool')?.packages[0], 'xdotool')
})

test('提速 / 让路相关配置的默认值与覆盖', async () => {
  const { resolveSettings, SETTINGS_KEYS } = await import('../lib/settings.js')
  const env = { HOME: '/nonexistent-home', DSH_LINUX_CONFIG: '/nonexistent/cfg.json' }
  const d = resolveSettings({}, env)
  assert.equal(d.screenshotMaxWidth, 1600)
  assert.equal(d.autoScreenshot, true)
  assert.equal(d.yieldToUser, true)
  assert.equal(d.restorePointer, true)
  const o = resolveSettings({}, { ...env, DSH_LINUX_SCREENSHOT_MAX_WIDTH: '0', DSH_LINUX_AUTO_SCREENSHOT: 'off', DSH_LINUX_YIELD_TO_USER: '0', DSH_LINUX_RESTORE_POINTER: 'false' })
  assert.equal(o.screenshotMaxWidth, 0)
  assert.equal(o.autoScreenshot, false)
  assert.equal(o.yieldToUser, false)
  assert.equal(o.restorePointer, false)
  for (const key of ['screenshotMaxWidth', 'autoScreenshot', 'yieldToUser', 'restorePointer']) assert.ok(SETTINGS_KEYS.includes(key), key)
})

test('写操作工具会附带动作后截图的输出字段', async () => {
  const { createTools } = await import('../lib/tools.js')
  const tools = createTools({ get: () => null, tools: {} }, {})
  for (const name of ['linux_click', 'linux_type', 'linux_key', 'linux_scroll', 'linux_drag']) {
    const tool = tools.find(t => t.name === name)
    assert.ok(tool.output.schema.properties.after_screenshot, name)
  }
  // 只读工具不受影响
  assert.ok(!tools.find(t => t.name === 'linux_windows').output.schema.properties.after_screenshot)
})

test('KDE Wayland：AT-SPI 窗口内逻辑坐标换算为屏幕物理坐标', async () => {
  const { applyA11yBoxMapping } = await import('../lib/kwin.js')
  const windows = [
    { pid: 10, title: '文档 — Kate', x11: false, dpr: 1.7, client: { x: 651, y: 122, width: 874, height: 518 } },
    { pid: 10, title: '另一个 — Kate', x11: false, dpr: 1.7, client: { x: 0, y: 0, width: 400, height: 300 } },
    { pid: 20, title: 'xterm', x11: true, dpr: 1.7, client: { x: 5, y: 5, width: 100, height: 100 } },
    // 客户端装饰：表面比客户区大一圈阴影
    { pid: 30, title: 'Chrome', x11: false, dpr: 2, client: { x: 100, y: 50, width: 1000, height: 800 } },
  ]
  const tree = {
    apps: [
      { name: 'kate', pid: 10, nodes: { role: 'application', box: null, children: [
        { role: 'frame', name: '文档  — Kate', box: { x: 0, y: 0, width: 874, height: 518 }, children: [
          { role: 'button', name: '保存', box: { x: 10, y: 20, width: 30, height: 10 }, children: [] },
        ] },
      ] } },
      { name: 'xterm', pid: 20, nodes: { role: 'application', box: null, children: [
        { role: 'frame', name: 'xterm', box: { x: 9, y: 9, width: 170, height: 170 }, children: [] },
      ] } },
      { name: 'chrome', pid: 30, nodes: { role: 'application', box: null, children: [
        { role: 'frame', name: 'Chrome', box: { x: 0, y: 0, width: 1040, height: 840 }, children: [
          { role: 'button', name: 'go', box: { x: 20, y: 20, width: 10, height: 10 }, children: [] },
        ] },
      ] } },
    ],
  }
  applyA11yBoxMapping(tree, windows)
  const kateButton = tree.apps[0].nodes.children[0].children[0].box
  assert.deepEqual(kateButton, { x: Math.round(661 * 1.7), y: Math.round(142 * 1.7), width: 51, height: 17 })
  // XWayland 客户端本来就是全局坐标，不动
  assert.deepEqual(tree.apps[1].nodes.children[0].box, { x: 9, y: 9, width: 170, height: 170 })
  // CSD 阴影 20px 对称扣掉：(100 + 20 - 20) * 2
  assert.deepEqual(tree.apps[2].nodes.children[0].children[0].box, { x: 200, y: 100, width: 20, height: 20 })
  assert.equal(tree.coordinateSpace, 'screen')

  const found = { matches: [{ pid: 10, frame: '另一个 — Kate', box: { x: 1, y: 1, width: 2, height: 2 } }] }
  applyA11yBoxMapping(found, windows)
  assert.deepEqual(found.matches[0].box, { x: 2, y: 2, width: 3, height: 3 })
})

test('linux_app_action 是受门禁保护的写操作工具', async () => {
  const { WRITE_TOOLS } = await import('../lib/guard.js')
  const { createTools } = await import('../lib/tools.js')
  assert.ok(WRITE_TOOLS.has('linux_app_action'))
  const tool = createTools({ get: () => null, tools: {} }, {}).find(t => t.name === 'linux_app_action')
  assert.ok(tool)
  assert.deepEqual(tool.parameters.required, ['app', 'name_contains'])
  assert.ok(tool.parameters.properties.pid && tool.parameters.properties.window_title)
})
