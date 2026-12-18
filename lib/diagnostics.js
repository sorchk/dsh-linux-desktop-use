/**
 * Dependency and permission self-check for the Linux computer-use plugin.
 *
 * One implementation, two callers: the `linux_check_env` agent tool and the
 * "检查依赖" button on the plugin detail page both come through here, so the
 * model and the operator always read the same report.
 */
import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs'
import { readSettingsFile, resolveSettings } from './settings.js'
import { buildEnv, exec, findBinary } from './x11.js'
import { NEED, allPackages, dependenciesFor, isKdeWaylandEnv, planInstall, summarizeDependencies } from './dependencies.js'
import { runKwinScript } from './kwin.js'
import { ydotoolSocket } from './ydotool.js'
import { accessSync, constants as fsConstants } from 'node:fs'
import { probePackages } from './installer.js'
import { BROWSER_BINARIES } from './browser.js'
import { buildA11yEnvironment, translateA11yError } from './a11y-env.js'
import { listA11yApps } from './browser-runtime.js'

/** How a missing dependency is reported in the issue list. */
const NEED_LEVEL = {
  [NEED.REQUIRED]: 'error',
  [NEED.RECOMMENDED]: 'warning',
  [NEED.OPTIONAL]: 'info',
}

/** How a missing dependency is worded in the issue list. */
const NEED_LABEL = {
  [NEED.REQUIRED]: '必需',
  [NEED.RECOMMENDED]: '建议',
  [NEED.OPTIONAL]: '可选',
}

function firstLine(text) {
  const line = String(text ?? '').split('\n').map(entry => entry.trim()).find(entry => entry.length > 0)
  return line ?? ''
}

async function probeVersion(name, args, env) {
  try {
    const { text } = await exec(name, args, { env, timeoutMs: 4000 })
    return firstLine(text)
  } catch {
    return ''
  }
}

function fileState(path) {
  if (!path) return { path: '', exists: false, readable: false, writable: false }
  try {
    const stats = statSync(path)
    return {
      path,
      exists: true,
      readable: true,
      writable: true,
      size: stats.size,
      mode: (stats.mode & 0o777).toString(8),
    }
  } catch {
    return { path, exists: existsSync(path), readable: false, writable: false }
  }
}

/**
 * 汇总 AT-SPI（无障碍）能力的可用性。
 *
 * AT-SPI 是**可选增强**：它只影响 linux_app_state / linux_set_value，
 * 缺失时只是这两个工具不可用，其余功能完全不受影响，所以这里只做状态汇总，
 * 判定逻辑单独抽出来是为了能单元测试。
 *
 * @param {{python3:{present:boolean,path:string},gi:{ready:boolean,detail:string},bus:{exists:boolean,path:string}}} probe 探测结果。
 * @returns {object} a11y 段。
 */
export function describeA11yState(probe = {}) {
  const python3 = probe.python3 ?? { present: false, path: '' }
  const gi = probe.gi ?? { ready: false, detail: '' }
  const bus = probe.bus ?? { exists: false, path: '' }

  const reasons = []
  if (!python3.present) reasons.push('缺少 python3 可执行文件')
  if (!gi.ready) reasons.push(`python3 的 gi/Atspi 绑定不可用${gi.detail ? `：${gi.detail}` : ''}`)
  if (!bus.exists) reasons.push(`无障碍总线 socket 不存在（${bus.path}）`)

  return {
    available: reasons.length === 0,
    python3: Boolean(python3.present),
    python3Path: python3.path ?? '',
    gi: Boolean(gi.ready),
    bus: Boolean(bus.exists),
    busPath: bus.path ?? '',
    detail: reasons.join('；'),
  }
}

/**
 * 探测 AT-SPI 相关的依赖是否就绪。
 * @param {object} options.env 探测用的环境。
 * @returns {Promise<object>} 探测结果。
 */
async function probeA11y(env) {
  const python3Path = findBinary('python3', env)
  // 新版 at-spi2-core 的 socket 叫 bus_0（按显示号编号），旧版叫 bus：都认。
  const busDir = `/run/user/${typeof process.getuid === 'function' ? process.getuid() : 0}/at-spi`
  let busPath = `${busDir}/bus`
  try {
    const found = readdirSync(busDir).filter(name => /^bus(_\d+)?$/.test(name)).sort()
    if (found.length) busPath = `${busDir}/${found[0]}`
  } catch {
    // 目录不存在：保持默认路径，下面报不存在
  }

  let giReady = false
  let giDetail = ''
  if (python3Path) {
    try {
      const { text } = await exec(
        python3Path,
        ['-c', 'import gi; gi.require_version("Atspi", "2.0"); from gi.repository import Atspi; print("ok")'],
        { env, timeoutMs: 6000 },
      )
      giReady = /ok/.test(text)
      if (!giReady) giDetail = firstLine(text)
    } catch (error) {
      giReady = false
      giDetail = firstLine(error?.text ?? error?.message ?? '')
    }
  } else {
    giDetail = '未找到 python3'
  }

  return {
    python3: { present: Boolean(python3Path), path: python3Path ?? '' },
    gi: { ready: giReady, detail: giDetail },
    bus: { exists: existsSync(busPath), path: busPath },
  }
}

/**
 * 探测浏览器自动化能力是否就绪。
 *
 * 插件读网页靠的是 **AT-SPI 无障碍树 + XTEST**，不走 CDP。三个条件缺一不可：
 * 1. 装了 chromium / chrome；
 * 2. 浏览器实例注册到了无障碍总线（`org.a11y.atspi.Registry`）；
 * 3. 实例带 `--force-renderer-accessibility`（否则网页只会暴露 2 个空节点）。
 *
 * @param {object} options.env 探测用的环境。
 * @param {object} options.settings 已解析的插件设置。
 * @returns {Promise<object>} 浏览器段。
 */
async function probeBrowser(env, settings) {
  const childEnv = buildEnv(settings)

  let binary = ''
  let binaryPath = ''
  for (const name of BROWSER_BINARIES) {
    const path = findBinary(name, env)
    if (path) {
      binary = name
      binaryPath = path
      break
    }
  }

  const instances = []
  let busError = ''
  try {
    const a11yEnv = await buildA11yEnvironment(settings, childEnv)
    const apps = await listA11yApps(a11yEnv, 6000)
    for (const app of apps) {
      if (!/chrom(e|ium)/i.test(String(app.name ?? ''))) continue
      instances.push({
        name: String(app.name ?? ''),
        pid: Number(app.pid) || 0,
        accessible: browserHasAccessibilityFlag(app.pid),
      })
    }
  } catch (error) {
    busError = translateA11yError(error).message ?? String(error?.message ?? error)
  }

  const accessibleInstances = instances.filter(item => item.accessible)

  return {
    binary,
    binaryPath,
    available: Boolean(binary),
    instances,
    accessibleInstances: accessibleInstances.length,
    instanceCount: instances.length,
    busError,
    detail: [
      binary ? '' : `未找到浏览器可执行文件（尝试过 ${BROWSER_BINARIES.join(' / ')}）`,
      busError,
      instances.length === 0 && !busError ? '无障碍总线上没有注册任何 Chromium 实例' : '',
      accessibleInstances.length === 0 && instances.length > 0
        ? '已注册的实例都没有 --force-renderer-accessibility，网页内容读不到'
        : '',
    ].filter(Boolean).join('；'),
  }
}

/**
 * 看某个进程的命令行里有没有 `--force-renderer-accessibility`。
 * @param {number|string} pid 进程号。
 * @returns {boolean} 是否带该参数。
 */
function browserHasAccessibilityFlag(pid) {
  if (!pid) return false
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    return cmdline.includes('--force-renderer-accessibility')
  } catch {
    return false
  }
}

/**
 * Run the full self-check.
 * @param options.config - the bundle configuration object, if any.
 * @param options.env - the environment to probe (defaults to the process env).
 * @returns a structured report; `ok` is true when no error-level issue was found.
 */
export async function checkEnvironment({ config = {}, env = process.env } = {}) {
  const settings = resolveSettings(config, env)
  const childEnv = buildEnv(settings)
  const issues = []

  // 1. The dependency catalog: every helper binary **and** every system
  //    package the plugin relies on (python3-gi, gir1.2-atspi-2.0,
  //    at-spi2-core, libatk-adaptor …).
  const kdeWayland = isKdeWaylandEnv(env)
  const catalog = dependenciesFor(env)
  const packageStates = await probePackages(allPackages(catalog), { env })
  const packageStateByName = new Map(packageStates.map(entry => [entry.name, entry]))

  // AT-SPI 的功能可用性（gi 绑定 + 无障碍总线）决定 python3-gi 与
  // gir1.2-atspi-2.0 是否真的能用，因此先探测一次 a11y。
  const a11y = describeA11yState(await probeA11y(childEnv))

  const binaries = []
  const dependencies = []
  for (const entry of catalog) {
    const packages = entry.packages ?? []
    const entryPackages = packages
      .map(name => packageStateByName.get(name))
      .filter(Boolean)
    const packageInstalled =
      entryPackages.length > 0 && entryPackages.every(state => state.state === 'installed')

    let present = false
    let path = ''
    let version = ''
    let detail = ''

    if (entry.kind === 'binary') {
      path = findBinary(entry.binary, env) ?? ''
      present = Boolean(path)
      version = path ? await probeVersion(entry.binary, entry.versionArgs, childEnv) : ''
      if (!present && packageInstalled) {
        detail = '系统包已安装，但可执行文件不在 PATH 中'
      }
    } else {
      present = packageInstalled
      version = entryPackages.find(state => state.version)?.version ?? ''
      if (present && !a11y.gi && (entry.id === 'python3-gi' || entry.id === 'gir1.2-atspi-2.0')) {
        present = false
        detail = `软件包已安装，但 gi/Atspi 绑定导入失败：${a11y.detail || '未知原因'}`
      } else if (!present) {
        detail = entryPackages.map(state => state.detail).filter(Boolean).join('；')
      }
    }

    dependencies.push({
      id: entry.id,
      label: entry.label,
      kind: entry.kind,
      need: entry.need,
      purpose: entry.purpose,
      present,
      path,
      version,
      detail,
      packages,
      packageStates: entryPackages.map(state => ({
        name: state.name,
        state: state.state,
        version: state.version,
      })),
    })

    if (entry.kind === 'binary') {
      binaries.push({
        name: entry.binary,
        required: entry.need === NEED.REQUIRED,
        need: entry.need,
        purpose: entry.purpose,
        present,
        path,
        version,
      })
    }

    if (!present) {
      issues.push({
        level: NEED_LEVEL[entry.need] ?? 'info',
        code: `missing-dependency:${entry.id}`,
        message: `缺少${NEED_LABEL[entry.need] ?? '可选'}依赖 ${entry.label}（${entry.purpose}）。`
          + (packages.length > 0 ? `安装命令：sudo apt-get install -y ${packages.join(' ')}` : ''),
      })
    }
  }

  const install = planInstall(dependencies)

  // 2a. KDE Plasma Wayland: X11/XTEST checks do not apply; probe the real backends.
  let wayland = null
  if (kdeWayland) {
    wayland = { kwinScripting: false, ydotoold: false, uinput: false, clipboard: false, scale: null, socket: ydotoolSocket(env) }
    try {
      wayland.scale = await runKwinScript(childEnv, 'emit((workspace.screens[0]&&workspace.screens[0].devicePixelRatio)||1)', { timeoutMs: 8000 })
      wayland.kwinScripting = true
    } catch (error) {
      issues.push({ level: 'error', code: 'kwin-scripting', message: `无法调用 KWin 脚本接口，窗口工具不可用：${error.message}` })
    }
    wayland.ydotoold = existsSync(wayland.socket)
    if (!wayland.ydotoold) {
      issues.push({ level: 'error', code: 'ydotoold-not-running', message: `ydotoold 未运行（找不到 ${wayland.socket}），鼠标键盘工具不可用。启动：systemctl --user enable --now ydotool.service` })
    }
    try {
      accessSync('/dev/uinput', fsConstants.W_OK)
      wayland.uinput = true
    } catch {
      issues.push({ level: 'error', code: 'uinput-not-writable', message: '当前用户无权写 /dev/uinput，ydotoold 无法创建虚拟输入设备。需要 udev 规则：KERNEL=="uinput", TAG+="uaccess"' })
    }
    if (findBinary('qdbus6', env)) {
      try {
        await exec('qdbus6', ['org.kde.klipper', '/klipper'], { env: childEnv, timeoutMs: 5000 })
        wayland.clipboard = true
      } catch {
        // reported below
      }
    }
    if (!wayland.clipboard) {
      issues.push({ level: 'warning', code: 'klipper-unavailable', message: 'Klipper 剪贴板不可用，linux_type 无法输入中文等非 ASCII 文字（ASCII 不受影响）。' })
    }
    // AT-SPI：Qt / Chromium 程序只有在 a11y 总线 IsEnabled=true 时才导出控件树。
    if (findBinary('busctl', env)) {
      try {
        const { stdout } = await exec('busctl', ['--user', 'get-property', 'org.a11y.Bus', '/org/a11y/bus', 'org.a11y.Status', 'IsEnabled'], { env: childEnv, timeoutMs: 5000 })
        wayland.a11yEnabled = /\btrue\b/.test(String(stdout))
      } catch {
        wayland.a11yEnabled = false
      }
      if (!wayland.a11yEnabled) {
        issues.push({
          level: 'warning',
          code: 'a11y-not-enabled',
          message: '无障碍总线未开启（org.a11y.Status.IsEnabled=false），Qt / Chrome / Electron 程序不会导出控件树，'
            + 'linux_app_state / linux_app_action / linux_set_value 基本读不到东西。开启并持久化：'
            + 'gsettings set org.gnome.desktop.interface toolkit-accessibility true（Chrome / Electron 需重启后生效）。',
        })
      }
    }
  }

  // 2. The X session itself (skipped on KDE Wayland, where XWayland is incidental).
  const display = kdeWayland ? '' : settings.display
  const displayNumber = /^:(\d+)$/.exec(display)?.[1] ?? ''
  const socketPath = displayNumber ? `/tmp/.X11-unix/X${displayNumber}` : ''
  const socketExists = socketPath ? existsSync(socketPath) : false
  if (kdeWayland) {
    // checked in 2a
  } else if (!display) {
    issues.push({
      level: 'error',
      code: 'no-display',
      message: '未找到 X display，请设置 DISPLAY 或 DSH_LINUX_DISPLAY。',
    })
  } else if (!socketExists) {
    issues.push({
      level: 'error',
      code: 'display-socket-missing',
      message: `X socket ${socketPath} 不存在，目标桌面 ${display} 未运行。`,
    })
  }

  const xauthority = fileState(settings.xauthority)
  if (kdeWayland) {
    // XWayland handles its own auth; not needed by the Wayland backends
  } else if (!settings.xauthority) {
    issues.push({
      level: 'warning',
      code: 'no-xauthority',
      message: '未找到 Xauthority 文件，X11 连接可能因鉴权失败。',
    })
  } else if (!xauthority.exists) {
    issues.push({
      level: 'error',
      code: 'xauthority-missing',
      message: `Xauthority 文件不存在：${settings.xauthority}`,
    })
  }

  let xtest = false
  let wm = false
  let geometry = ''
  if (display && socketExists) {
    if (findBinary('xdpyinfo', env)) {
      try {
        const { text } = await exec('xdpyinfo', [], { env: childEnv, timeoutMs: 5000 })
        xtest = /\bXTEST\b/.test(text)
      } catch {
        xtest = false
      }
    }
    if (!xtest && findBinary('xdotool', env)) {
      try {
        await exec('xdotool', ['getmouselocation'], { env: childEnv, timeoutMs: 5000 })
        xtest = true
      } catch {
        xtest = false
      }
    }
    if (findBinary('xprop', env)) {
      try {
        const { text } = await exec('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], {
          env: childEnv,
          timeoutMs: 5000,
        })
        wm = /window id #\s*0x[0-9a-f]+/i.test(text)
      } catch {
        wm = false
      }
    }
    if (findBinary('xdotool', env)) {
      try {
        const { text } = await exec('xdotool', ['getdisplaygeometry'], { env: childEnv, timeoutMs: 5000 })
        geometry = firstLine(text)
      } catch {
        geometry = ''
      }
    }
    if (!xtest) {
      issues.push({
        level: 'error',
        code: 'no-xtest',
        message: '目标会话未启用 XTEST，鼠标与键盘注入不可用。',
      })
    }
    if (!wm) {
      issues.push({
        level: 'warning',
        code: 'no-ewmh',
        message: '未检测到 EWMH 窗口管理器，窗口列举与激活可能不可用。',
      })
    }
  }

  if (settings.approvalMode !== 'off') {
    issues.push({
      level: 'info',
      code: 'approval-needs-ask-policy',
      message: `写操作需要审批（approvalMode=${settings.approvalMode}）。若 DSH 会话处于「完全权限」(danger-full-access，审批策略 never)，`
        + '审批请求会被自动拒绝（报「审批结果：rejected」），需切到会询问的权限模式，或调整本插件的 approvalMode。',
    })
  }

  // 3. The plugin's own configuration.
  const file = readSettingsFile(env)
  const configState = fileState(file.path)
  if (!configState.exists) {
    issues.push({
      level: 'info',
      code: 'config-missing',
      message: `配置文件 ${file.path} 尚不存在，当前使用自动探测的默认值。`,
    })
  } else if (!configState.writable) {
    issues.push({
      level: 'warning',
      code: 'config-readonly',
      message: `配置文件 ${file.path} 不可写，界面上的配置修改将无法保存。`,
    })
  }

  const hostHasDisplay = Boolean(env.DISPLAY)
  if (!hostHasDisplay) {
    issues.push({
      level: 'info',
      code: 'host-without-display',
      message: 'DSH 宿主进程自身没有 DISPLAY，插件使用自动探测结果（可手动指定覆盖）。',
    })
  }

  // 4. AT-SPI（可选增强）。a11y 已在第 1 步探测过。
  if (!a11y.available) {
    issues.push({
      level: 'info',
      code: 'a11y-unavailable',
      message: `无障碍树功能不可用（${a11y.detail}）。安装命令：sudo apt-get install -y at-spi2-core libatk-adaptor python3-gi gir1.2-atspi-2.0；其余工具不受影响。`,
    })
  }

  // 5. 浏览器自动化能力（linux_browser_*）。AT-SPI 就绪但浏览器没注册时，
  //    要明确告诉用户「用 linux_browser_launch 起一个专用实例」。
  const browser = await probeBrowser(env, settings)
  if (!browser.available) {
    issues.push({
      level: 'warning',
      code: 'browser-missing',
      message: `未找到 Chromium / Chrome 可执行文件（尝试过 ${BROWSER_BINARIES.join(' / ')}），`
        + 'linux_browser_* 工具不可用；安装命令：sudo apt-get install -y chromium。',
    })
  } else if (browser.busError) {
    issues.push({
      level: 'warning',
      code: 'browser-bus-unavailable',
      message: `无法访问无障碍总线，linux_browser_* 工具不可用：${browser.busError}`,
    })
  } else if (browser.accessibleInstances === 0) {
    issues.push({
      level: 'info',
      code: 'browser-no-accessible-instance',
      message: browser.instanceCount > 0
        ? '已注册的浏览器实例都没有 --force-renderer-accessibility，网页内容读不到；'
          + '请用 linux_browser_launch 启动一个专用实例。'
        : '无障碍总线上没有浏览器实例，请用 linux_browser_launch 启动一个专用实例。',
    })
  }

  const errors = issues.filter(issue => issue.level === 'error')
  const warnings = issues.filter(issue => issue.level === 'warning')

  return {
    ok: errors.length === 0,
    checkedAt: new Date().toISOString(),
    settings: {
      display: settings.display,
      xauthority: settings.xauthority,
      approvalMode: settings.approvalMode,
      requireApproval: settings.requireApproval,
      ttlMs: settings.ttlMs,
      allowedWindows: settings.allowedWindows,
      timeoutMs: settings.timeoutMs,
      configPath: settings.configPath,
    },
    session: kdeWayland ? 'kde-wayland' : 'x11',
    wayland,
    binaries,
    x11: {
      display,
      socketPath,
      socketExists,
      xauthority: xauthority.path,
      xauthorityExists: xauthority.exists,
      xauthorityMode: xauthority.mode ?? '',
      xtest,
      ewmh: wm,
      geometry,
    },
    config: {
      path: file.path,
      exists: configState.exists,
      writable: configState.writable,
      mode: configState.mode ?? '',
      values: file.values,
    },
    a11y,
    browser,
    dependencies,
    packages: packageStates,
    install: {
      needed: install.packages.length > 0,
      packages: install.packages,
      dependencies: install.dependencies,
      command: install.command,
    },
    summary: {
      errors: errors.length,
      warnings: warnings.length,
      binariesPresent: binaries.filter(entry => entry.present).length,
      binariesTotal: binaries.length,
      dependenciesPresent: summarizeDependencies(dependencies).present,
      dependenciesTotal: dependencies.length,
      dependenciesMissing: summarizeDependencies(dependencies).missing,
    },
    issues,
  }
}
