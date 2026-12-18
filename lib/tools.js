/**
 * Model-facing tools for controlling the local Linux desktop.
 *
 * Every tool is a plain object shaped like a `ToolDefinition`: raw JSON Schema
 * for `parameters` and `output.schema`, a `render` projection for the
 * model-facing content blocks, and an `execute` implementation.
 */
import {
  activateWindow,
  activeWindow,
  binaryStatus,
  buildEnv,
  captureFingerprint,
  captureScreen,
  captureWindow,
  click,
  displayGeometry,
  drag,
  listDisplays,
  listWindows,
  listWindowsWithClass,
  moveMouse,
  pointerLocation,
  pressKey,
  scaleImage,
  scroll,
  setWindowFrame,
  typeText,
  windowGeometry,
} from './x11.js'
import {
  buildApplicationCatalog,
  buildLaunchPlan,
  findApp,
  findSessionBusAddress,
  findTerminalEmulator,
  groupWindowsByClass,
  launchApp,
  loadDesktopEntries,
  matchRunningGroups,
} from './apps.js'
import {
  buildWindowChecks,
  compareFingerprints,
  describeCheck,
  evaluateChecks,
} from './verify.js'
import {
  ATSPI_SCRIPT_PATH,
  DEFAULT_MAX_DEPTH,
  buildA11yRequest,
  collectNodes,
  nodeBox,
  nodeCenter,
  pickEditableNode,
  runA11y,
  trimTree,
} from './atspi.js'
import { resolveSettings } from './settings.js'
import { checkEnvironment } from './diagnostics.js'
import { guardAction, WRITE_TOOLS } from './guard.js'
import { buildA11yEnvironment, translateA11yError } from './a11y-env.js'
import {
  BROWSER_BINARIES,
  buildBrowserLaunchPlan,
  defaultProfileDir,
  readBrowserState,
  summarizePage,
  writeBrowserState,
} from './browser.js'
import {
  boxOf,
  browserWindowTitle,
  buildBrowserEnv,
  centerOf,
  clickPoint,
  describeCandidates,
  findBrowserBinary,
  findBrowserInstanceByProfile,
  findProcessByProfile,
  focusBrowserWindow,
  focusNode,
  isBrowserApp,
  listA11yApps,
  locateAddressBar,
  locateClickable,
  locateInput,
  navigateBrowser,
  performNodeAction,
  preferredActionOf,
  resolveBrowserSession,
  spawnBrowser,
  typeIntoFocus,
  waitForBrowserRegistration,
} from './browser-runtime.js'
import {
  getObservation,
  invalidateObservation,
  recordObservation,
  toScreenPoint,
  updateFingerprint,
} from './observe.js'

const BUTTONS = { left: 1, middle: 2, right: 3 }

/**
 * Caution appended to every state-changing tool description.
 *
 * The tools inject real XTEST events into the user's live desktop, so a wrong
 * action by the model can cause irreversible damage. The plugin therefore
 * expects to run inside a sandbox / isolated desktop.
 */
const WRITE_SAFETY_NOTE =
  ' CAUTION: this performs a real change on the live desktop — a wrong action can delete files, overwrite documents, leak credentials or trigger irreversible operations such as payments. Run the agent inside a sandbox or isolated desktop, and keep approvalMode="all" so every write is confirmed by a human.'

/** Require an integer argument inside an inclusive range. */
function requireInt(value, name, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${name} 必须是数字`)
  }
  const rounded = Math.round(value)
  if (rounded < min || rounded > max) {
    throw new Error(`${name} 超出范围（${min}..${max}）`)
  }
  return rounded
}

/** Require a non-empty string argument. */
function requireText(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${name} 必须是非空字符串`)
  }
  return value
}

/** Parse a `x,y,width,height` region string. */
function parseRegion(value) {
  if (typeof value !== 'string') throw new Error('region 必须是 "x,y,width,height" 字符串')
  const parts = value.split(',').map(part => Number(part.trim()))
  if (parts.length !== 4 || parts.some(part => !Number.isFinite(part))) {
    throw new Error('region 必须是 "x,y,width,height" 字符串')
  }
  const [x, y, width, height] = parts
  if (width <= 0 || height <= 0) throw new Error('region 的宽高必须大于 0')
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
}

/** 审批与观察门禁统一走 guard.js（见该文件的分级审批说明）。 */

/**
 * 把页面元素列表压缩成模型真正需要的几个字段。
 * @param {object[]} list 元素列表。
 * @param {number} limit 最多保留多少个。
 * @returns {object[]} 压缩后的列表。
 */
function compactElements(list, limit = 40) {
  return (Array.isArray(list) ? list : []).slice(0, limit).map(item => ({
    role: item.role,
    name: item.name,
    description: item.description,
    path: item.path,
  }))
}

/**
 * 准备一个「浏览器会话」：读 AX 树 + 定位到具体实例。
 *
 * 浏览器不走 CDP，整条链路只有 AT-SPI 这一条，因此每次操作前都要重新读树，
 * 保证拿到的页面状态是最新的。
 *
 * @param {object} current 生效配置。
 * @param {object} env X11 环境。
 * @param {{pid?:number,app?:string,max_depth?:number}} args 工具参数。
 * @returns {Promise<{a11yEnv:object,session:object}>} 会话信息。
 */
async function resolveBrowserContext(current, env, args = {}) {
  const a11yEnv = await buildA11yEnvironment(current, env)
  const state = readBrowserState(env)
  const pid = Number.isFinite(Number(args.pid)) && Number(args.pid) > 0
    ? Number(args.pid)
    : undefined
  const app = typeof args.app === 'string' ? args.app.trim() : ''
  const maxDepth = Number.isFinite(Number(args.max_depth))
    ? Math.min(Math.max(Math.round(Number(args.max_depth)), 1), 20)
    : 20
  const session = await resolveBrowserSession(a11yEnv, {
    pid,
    app,
    state,
    maxDepth,
    timeoutMs: current.timeoutMs,
  })
  return { a11yEnv, session }
}

/**
 * 把定位结果转成「要么命中、要么给出可操作的报错」。
 * @param {{node:object|null,ambiguous:boolean,candidates:object[]}} located 定位结果。
 * @param {string} what 控件类型描述（用于报错文案）。
 * @returns {object} 命中的节点。
 */
function requireLocated(located, what) {
  if (located.ambiguous) {
    throw new Error(
      `匹配到多个${what}：${describeCandidates(located.candidates)}。` +
      '请补充 role / name_contains，或用 index 指定其中一个。',
    )
  }
  if (!located.node) {
    throw new Error(
      `没有找到符合条件的${what}。先用 linux_browser_state 看看页面上有哪些控件。`,
    )
  }
  return located.node
}

/**
 * 把一组坐标解析成屏幕绝对坐标。
 * - space="screen"（默认）：x/y 就是屏幕绝对像素。
 * - space="local"：x/y 是"最近一次观察截图"里的像素，由插件加上区域原点。
 * @param {object} current 生效配置。
 * @param {string} toolName 工具名（用于报错文案）。
 * @param {number} x X 像素。
 * @param {number} y Y 像素。
 * @param {string} space 坐标空间。
 * @param {object|null} observation 最近一次观察（local 空间必须存在）。
 */
function resolvePoint(toolName, x, y, space, observation) {
  if (space !== 'local') return { x, y }
  if (!observation) {
    throw new Error(`${toolName} 使用 local 坐标，但没有观察记录：请先调用 linux_screenshot。`)
  }
  return toScreenPoint(x, y, observation.origin, observation.scale)
}

/** 读取坐标空间参数，非法值直接报错。 */
function resolveSpace(value, toolName) {
  if (value === undefined || value === null || value === '') {
    // 最近一次截图被缩放或只截了局部时，模型看到的是「图上像素」，默认按图换算；
    // 原尺寸全屏截图两者相同，保持 screen。
    const obs = getObservation()
    return obs && (obs.scale !== 1 || obs.origin.x !== 0 || obs.origin.y !== 0) ? 'local' : 'screen'
  }
  if (value === 'screen' || value === 'local') return value
  throw new Error(`${toolName} 的 space 只能是 "screen"（屏幕绝对像素）或 "local"（观察截图内像素）`)
}

const IMAGE_VALUE_SCHEMA = {
  type: 'object',
  properties: {
    attachmentId: { type: 'string' },
    mediaType: { type: 'string' },
    bytes: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    name: { type: 'string' },
  },
  required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
}

/** Rebuild the attachment reference an image block carries. */
function imageRef(image) {
  return {
    attachmentId: image.attachmentId,
    mediaType: image.mediaType,
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    ...image.name === undefined ? {} : { name: image.name },
  }
}

/**
 * Build every desktop tool.
 * @param ctx - the plugin context, used for the `tools`, `attachments` and `approval` services.
 * @param config - the configuration object handed to `apply(ctx, config)`.
 * @returns the tool definitions to register.
 */
export function createTools(ctx, config = {}) {
  const settings = () => resolveSettings(config)
  return wrapWriteTools(ctx, settings, buildTools(ctx, config, settings))
}

function buildTools(ctx, config, settings) {
  return [
    {
      name: 'linux_screenshot',
      description: [
        'Capture the local Linux desktop and return the image itself.',
        'target=screen captures the whole screen; target=active_window captures the focused window;',
        'target=window captures one window by id; target=region captures "x,y,width,height".',
        'The image is downscaled by default (see max_width); mouse tools take coordinates as pixels of the most recent screenshot by default and the plugin maps them to the screen, so just read positions off the image.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            enum: ['screen', 'active_window', 'window', 'region'],
            description: '截图目标，默认 screen。',
          },
          window_id: {
            type: 'string',
            description: '窗口 id（以 linux_windows 返回的 id 为准：X11 为 0x01400004，KDE Wayland 为 {uuid}），target=window 时必填。',
          },
          region: {
            type: 'string',
            description: '区域 "x,y,width,height"，target=region 时必填。',
          },
          max_width: {
            type: 'integer',
            description: '可选：把截图缩放到该像素宽度；省略时用配置 screenshotMaxWidth（默认 1600），传 0 保持原分辨率（看小字时用）。',
          },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            target: { type: 'string' },
            label: { type: 'string' },
            width: { type: 'integer' },
            height: { type: 'integer' },
            bytes: { type: 'integer' },
            captureTool: { type: 'string' },
            origin_x: { type: 'integer' },
            origin_y: { type: 'integer' },
            coordinate_space: { type: 'string' },
            scale: { type: 'number' },
            image: IMAGE_VALUE_SCHEMA,
          },
          required: [
            'target',
            'label',
            'width',
            'height',
            'bytes',
            'captureTool',
            'origin_x',
            'origin_y',
            'coordinate_space',
            'scale',
            'image',
          ],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: [
              '<target>linux-desktop</target>',
              `<scope>${value.target} · ${value.label}</scope>`,
              `<origin>${value.origin_x},${value.origin_y}</origin>`,
              '<coordinate_space>screen</coordinate_space>',
              '<content>',
              `${value.image.mediaType} image, ${value.width}x${value.height} px, ${value.bytes} bytes (captured with ${value.captureTool})`,
              '</content>',
              '<coordinate_mapping>',
              `图中像素 (px,py) 对应屏幕绝对像素 (${value.origin_x}+px*${value.scale}, ${value.origin_y}+py*${value.scale})；`,
              value.scale !== 1 || value.origin_x !== 0 || value.origin_y !== 0
                ? '动作工具默认就按本图像素给坐标（space 省略即 local，由插件换算）；只有传 space="screen" 时才是屏幕绝对像素。'
                : '本图即全屏原尺寸，图上像素就是屏幕绝对像素。',
              '</coordinate_mapping>',
            ].join('\n'),
          },
          { type: 'image', attachment: imageRef(value.image) },
        ],
      },
      async execute(args) {
        const current = settings()
        const env = buildEnv(current)
        const target = typeof args.target === 'string' ? args.target : 'screen'
        let region
        let label = 'entire screen'
        let windowShot = null
        if (target === 'active_window') {
          const win = await activeWindow(env, { timeoutMs: current.timeoutMs })
          region = { x: win.x, y: win.y, width: win.width, height: win.height }
          label = win.title || win.id
          windowShot = win.id ? await captureWindow(env, win.id, { timeoutMs: current.timeoutMs }) : null
        } else if (target === 'window') {
          const windowId = requireText(args.window_id, 'window_id')
          // KDE Wayland：临时置顶/还原目标窗口再截，避免截到挡在上面的窗口。
          windowShot = await captureWindow(env, windowId, { timeoutMs: current.timeoutMs })
          region = windowShot?.region ?? await windowGeometry(env, windowId, { timeoutMs: current.timeoutMs })
          label = windowId
        } else if (target === 'region') {
          region = parseRegion(args.region)
          label = `${region.x},${region.y} ${region.width}x${region.height}`
        }
        const shot = windowShot ?? await captureScreen(env, { region, timeoutMs: current.timeoutMs })
        let data = shot.data
        const maxWidth = typeof args.max_width === 'number' ? args.max_width : current.screenshotMaxWidth
        if (maxWidth > 0) {
          data = await scaleImage(env, data, maxWidth, { timeoutMs: current.timeoutMs })
        }
        const attachments = ctx.get('attachments')
        if (!attachments) {
          throw new Error('没有挂载 attachments 服务，无法把截图交给模型')
        }
        const ref = await attachments.saveImage({
          data,
          mediaType: 'image/png',
          name: 'linux-screenshot.png',
        })
        // 记录这次观察：区域原点 + 图上像素→屏幕像素的倍率。
        const origin = { x: region?.x ?? 0, y: region?.y ?? 0 }
        // 全屏截图没有 region：原始宽度要从缩放前的 PNG 头里读（IHDR 宽度在偏移 16）。
        // 旧实现用缩放后的 ref.width，导致 max_width 时 scale 恒为 1、local 坐标换算错误。
        const rawWidth = shot.data.length > 24 && shot.data.readUInt32BE(12) === 0x49484452 ? shot.data.readUInt32BE(16) : 0
        const capturedWidth = region?.width ?? (rawWidth || ref.width)
        const scale = ref.width > 0 ? capturedWidth / ref.width : 1
        // 同时采集一份灰度指纹，供 linux_verify_state 判断画面是否变化。
        // 指纹取自缩放前的原始画面，和 verify_state 的取样方式保持一致。
        const [fingerprint, focused] = await Promise.all([
          captureFingerprint(env, shot.data, { timeoutMs: current.timeoutMs }),
          activeWindow(env, { timeoutMs: current.timeoutMs }).catch(() => null),
        ])
        recordObservation({
          activeWindowId: focused?.id ?? '',
          target,
          label,
          origin,
          width: ref.width,
          height: ref.height,
          scale,
          fingerprint,
          fingerprintRegion: region ?? null,
        })
        return {
          target,
          label,
          width: ref.width,
          height: ref.height,
          bytes: ref.bytes,
          captureTool: shot.tool,
          origin_x: origin.x,
          origin_y: origin.y,
          coordinate_space: 'screen',
          scale: Number(scale.toFixed(4)),
          image: {
            attachmentId: ref.attachmentId,
            mediaType: ref.mediaType,
            bytes: ref.bytes,
            width: ref.width,
            height: ref.height,
            name: ref.name ?? 'linux-screenshot.png',
          },
        }
      },
    },

    {
      name: 'linux_click',
      description:
        'Click a position on the Linux desktop. Coordinates are absolute screen pixels (origin at the top-left of the full screen) unless space="local" is given, in which case they are pixels inside the most recent screenshot. Requires a fresh linux_screenshot first.'
        + WRITE_SAFETY_NOTE,
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer', description: 'X 坐标（screen=屏幕绝对像素；local=观察截图内像素）。' },
          y: { type: 'integer', description: 'Y 坐标（screen=屏幕绝对像素；local=观察截图内像素）。' },
          space: {
            type: 'string',
            enum: ['screen', 'local'],
            description: '坐标空间，默认 screen（屏幕绝对像素）；local 表示按最近一次截图的像素给坐标。',
          },
          button: {
            type: 'string',
            enum: ['left', 'right', 'middle'],
            description: '鼠标键，默认 left。',
          },
          clicks: {
            type: 'integer',
            description: '点击次数（1..3），默认 1；2 表示双击。',
          },
        },
        required: ['x', 'y'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            x: { type: 'integer' },
            y: { type: 'integer' },
            button: { type: 'string' },
            clicks: { type: 'integer' },
            space: { type: 'string' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['x', 'y', 'button', 'clicks', 'space', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已在 (${value.x}, ${value.y}) 完成 ${value.button} 键点击（${value.clicks} 次）。`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const space = resolveSpace(args.space, 'linux_click')
        const rawX = requireInt(args.x, 'x', -100000, 100000)
        const rawY = requireInt(args.y, 'y', -100000, 100000)
        const button = typeof args.button === 'string' ? args.button : 'left'
        if (!BUTTONS[button]) throw new Error(`未知鼠标键：${button}`)
        const clicks = args.clicks === undefined ? 1 : requireInt(args.clicks, 'clicks', 1, 3)
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_click',
          args: { ...args, x: rawX, y: rawY },
        })
        const { x, y } = resolvePoint('linux_click', rawX, rawY, space, guarded.observation)
        await moveMouse(env, x, y, { timeoutMs: current.timeoutMs })
        await click(env, BUTTONS[button], clicks, { timeoutMs: current.timeoutMs })
        invalidateObservation()
        return {
          x,
          y,
          button,
          clicks,
          space,
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_move_mouse',
      description:
        'Move the mouse pointer without clicking. Useful for hover menus. Coordinates are absolute screen pixels unless space="local" is given. This tool never changes what is on screen, so it needs no approval.',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'integer', description: 'X 坐标（screen=屏幕绝对像素；local=观察截图内像素）。' },
          y: { type: 'integer', description: 'Y 坐标（screen=屏幕绝对像素；local=观察截图内像素）。' },
          space: {
            type: 'string',
            enum: ['screen', 'local'],
            description: '坐标空间，默认 screen（屏幕绝对像素）。',
          },
        },
        required: ['x', 'y'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            x: { type: 'integer' },
            y: { type: 'integer' },
            space: { type: 'string' },
          },
          required: ['x', 'y', 'space'],
        },
        render: (_args, value) => [
          { type: 'text', text: `鼠标已移动到 (${value.x}, ${value.y})。` },
        ],
      },
      async execute(args) {
        const current = settings()
        const env = buildEnv(current)
        const space = resolveSpace(args.space, 'linux_move_mouse')
        const rawX = requireInt(args.x, 'x', -100000, 100000)
        const rawY = requireInt(args.y, 'y', -100000, 100000)
        let observation = getObservation()
        if (space === 'local') {
          observation = await guardAction(ctx, current, null, {
            toolName: 'linux_move_mouse',
            args: { ...args, x: rawX, y: rawY },
            requireObservation: true,
          }).then(guarded => guarded.observation)
        }
        const { x, y } = resolvePoint('linux_move_mouse', rawX, rawY, space, observation)
        await moveMouse(env, x, y, { timeoutMs: current.timeoutMs })
        return { x, y, space }
      },
    },

    {
      name: 'linux_drag',
      description:
        'Drag from one screen position to another (press, move, release). Coordinates are absolute screen pixels unless space="local" is given. Requires a fresh linux_screenshot first.'
        + WRITE_SAFETY_NOTE,
      parameters: {
        type: 'object',
        properties: {
          from_x: { type: 'integer', description: '起始 X 坐标（screen=屏幕绝对像素；local=观察截图内像素）。' },
          from_y: { type: 'integer', description: '起始 Y 坐标。' },
          to_x: { type: 'integer', description: '终点 X 坐标。' },
          to_y: { type: 'integer', description: '终点 Y 坐标。' },
          space: {
            type: 'string',
            enum: ['screen', 'local'],
            description: '坐标空间，默认 screen（屏幕绝对像素）。',
          },
          button: {
            type: 'string',
            enum: ['left', 'right', 'middle'],
            description: '鼠标键，默认 left。',
          },
        },
        required: ['from_x', 'from_y', 'to_x', 'to_y'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            from_x: { type: 'integer' },
            from_y: { type: 'integer' },
            to_x: { type: 'integer' },
            to_y: { type: 'integer' },
            button: { type: 'string' },
            space: { type: 'string' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['from_x', 'from_y', 'to_x', 'to_y', 'button', 'space', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已把 ${value.button} 键从 (${value.from_x}, ${value.from_y}) 拖到 (${value.to_x}, ${value.to_y})。`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const space = resolveSpace(args.space, 'linux_drag')
        const rawFromX = requireInt(args.from_x, 'from_x', -100000, 100000)
        const rawFromY = requireInt(args.from_y, 'from_y', -100000, 100000)
        const rawToX = requireInt(args.to_x, 'to_x', -100000, 100000)
        const rawToY = requireInt(args.to_y, 'to_y', -100000, 100000)
        const button = typeof args.button === 'string' ? args.button : 'left'
        if (!BUTTONS[button]) throw new Error(`未知鼠标键：${button}`)
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_drag',
          args: { ...args, from_x: rawFromX, from_y: rawFromY, to_x: rawToX, to_y: rawToY },
        })
        const from = resolvePoint('linux_drag', rawFromX, rawFromY, space, guarded.observation)
        const to = resolvePoint('linux_drag', rawToX, rawToY, space, guarded.observation)
        await drag(env, from.x, from.y, to.x, to.y, BUTTONS[button], { timeoutMs: current.timeoutMs })
        invalidateObservation()
        return {
          from_x: from.x,
          from_y: from.y,
          to_x: to.x,
          to_y: to.y,
          button,
          space,
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_type',
      description:
        'Type literal text into the focused Linux window, as if the user typed it on the keyboard. Requires a fresh linux_screenshot first; text matching destructive semantics (delete/pay/credential) always needs approval.'
        + WRITE_SAFETY_NOTE,
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要输入的文本。' },
          clear: {
            type: 'boolean',
            description: '输入前先全选（ctrl+a）覆盖当前内容（可选，默认 false）。',
          },
          submit: {
            type: 'boolean',
            description: '输入后按回车提交（可选，默认 false）。',
          },
        },
        required: ['text'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            typed: { type: 'string' },
            length: { type: 'integer' },
            clear: { type: 'boolean' },
            submit: { type: 'boolean' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['typed', 'length', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已输入 ${value.length} 个字符：${value.typed}${
              value.clear ? '（先全选覆盖）' : ''
            }${value.submit ? '，并按回车提交' : ''}${
              value.risks.length > 0 ? `（命中敏感语义：${value.risks.join('、')}）` : ''
            }`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const text = typeof args.text === 'string' ? args.text : ''
        if (text.length === 0) throw new Error('text 不能为空')
        const clear = Boolean(args.clear)
        const submit = Boolean(args.submit)
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_type',
          args: { ...args, text },
        })
        if (clear) {
          await pressKey(env, 'ctrl+a', { timeoutMs: current.timeoutMs })
        }
        await typeText(env, text, { timeoutMs: current.timeoutMs })
        if (submit) {
          await pressKey(env, 'Return', { timeoutMs: current.timeoutMs })
        }
        invalidateObservation()
        return {
          typed: text,
          length: text.length,
          clear,
          submit,
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_key',
      description:
        'Send a key combination to the focused Linux window, e.g. "ctrl+s", "Return", "alt+Tab", "ctrl+shift+t". Requires a fresh linux_screenshot first.'
        + WRITE_SAFETY_NOTE,
      parameters: {
        type: 'object',
        properties: {
          keys: { type: 'string', description: 'xdotool 键名语法，如 ctrl+s / Return / alt+Tab。' },
        },
        required: ['keys'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            keys: { type: 'string' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['keys', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已发送按键组合：${value.keys}${
              value.risks.length > 0 ? `（命中敏感语义：${value.risks.join('、')}）` : ''
            }`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const keys = requireText(args.keys, 'keys')
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_key',
          args: { ...args, keys },
        })
        await pressKey(env, keys, { timeoutMs: current.timeoutMs })
        invalidateObservation()
        return { keys, risks: guarded.risks.map(risk => risk.id) }
      },
    },

    {
      name: 'linux_scroll',
      description:
        'Scroll the mouse wheel over the Linux desktop (or at a given position after moving the pointer there). Requires a fresh linux_screenshot first.'
        + WRITE_SAFETY_NOTE,
      parameters: {
        type: 'object',
        properties: {
          direction: {
            type: 'string',
            enum: ['up', 'down', 'left', 'right'],
            description: '滚动方向。',
          },
          amount: { type: 'integer', description: '滚动格数（1..20），默认 3。' },
          x: { type: 'integer', description: '可选：先移动到该 X 坐标再滚动。' },
          y: { type: 'integer', description: '可选：先移动到该 Y 坐标再滚动。' },
          space: {
            type: 'string',
            enum: ['screen', 'local'],
            description: 'x/y 的坐标空间，默认 screen（屏幕绝对像素）。',
          },
        },
        required: ['direction'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            direction: { type: 'string' },
            amount: { type: 'integer' },
            space: { type: 'string' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['direction', 'amount', 'space', 'risks'],
        },
        render: (_args, value) => [
          { type: 'text', text: `已向 ${value.direction} 滚动 ${value.amount} 格。` },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const direction = requireText(args.direction, 'direction')
        if (!['up', 'down', 'left', 'right'].includes(direction)) {
          throw new Error(`未知滚动方向：${direction}`)
        }
        const amount = args.amount === undefined ? 3 : requireInt(args.amount, 'amount', 1, 20)
        const space = resolveSpace(args.space, 'linux_scroll')
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_scroll',
          args: { ...args, direction, amount },
        })
        if (typeof args.x === 'number' && typeof args.y === 'number') {
          const point = resolvePoint(
            'linux_scroll',
            Math.round(args.x),
            Math.round(args.y),
            space,
            guarded.observation,
          )
          await moveMouse(env, point.x, point.y, { timeoutMs: current.timeoutMs })
        }
        await scroll(env, direction, amount, { timeoutMs: current.timeoutMs })
        invalidateObservation()
        return {
          direction,
          amount,
          space,
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_windows',
      description: 'List the open Linux windows with their ids, geometry and titles, plus the currently focused window.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            active: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                x: { type: 'integer' },
                y: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
              },
            },
            windows: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  pid: { type: 'integer' },
                  desktop: { type: 'integer' },
                  x: { type: 'integer' },
                  y: { type: 'integer' },
                  width: { type: 'integer' },
                  height: { type: 'integer' },
                  title: { type: 'string' },
                },
                required: ['id', 'title', 'x', 'y', 'width', 'height'],
              },
            },
            count: { type: 'integer' },
          },
          required: ['active', 'windows', 'count'],
        },
        render: (_args, value) => {
          const lines = value.windows.map(window =>
            `- ${window.id} "${window.title}" @ ${window.x},${window.y} ${window.width}x${window.height}`,
          )
          return [
            {
              type: 'text',
              text: [
                `<active>${value.active?.id ?? 'unknown'} "${value.active?.title ?? ''}"</active>`,
                `<count>${value.count}</count>`,
                '<windows>',
                ...lines,
                '</windows>',
              ].join('\n'),
            },
          ]
        },
      },
      async execute() {
        const current = settings()
        const env = buildEnv(current)
        const windows = await listWindows(env, { timeoutMs: current.timeoutMs })
        let active
        try {
          active = await activeWindow(env, { timeoutMs: current.timeoutMs })
        } catch {
          active = { id: '', title: '', x: 0, y: 0, width: 0, height: 0 }
        }
        return { active, windows, count: windows.length }
      },
    },

    {
      name: 'linux_activate_window',
      description:
        'Raise and focus a Linux window, selected by window id (as returned by linux_windows: 0x01400004 on X11, {uuid} on KDE Wayland) or by a case-insensitive title substring. Requires a fresh linux_screenshot first.'
        + WRITE_SAFETY_NOTE,
      parameters: {
        type: 'object',
        properties: {
          window_id: { type: 'string', description: '窗口 id（以 linux_windows 返回为准：X11 为 0x...，KDE Wayland 为 {uuid}）。' },
          title_contains: { type: 'string', description: '窗口标题的子串（不区分大小写）。' },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            activatedBy: { type: 'string' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['id', 'title', 'activatedBy', 'risks'],
        },
        render: (_args, value) => [
          { type: 'text', text: `已激活窗口 ${value.id} "${value.title}"（via ${value.activatedBy}）。` },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        let windowId = typeof args.window_id === 'string' ? args.window_id.trim() : ''
        let title = ''
        if (!windowId) {
          const needle = typeof args.title_contains === 'string' ? args.title_contains.trim() : ''
          if (!needle) throw new Error('需要 window_id 或 title_contains 之一')
          const windows = await listWindows(env, { timeoutMs: current.timeoutMs })
          const lower = needle.toLowerCase()
          const matches = windows.filter(window => window.title.toLowerCase().includes(lower))
          if (matches.length === 0) throw new Error(`没有标题包含 "${needle}" 的窗口`)
          const match = matches[0]
          windowId = match.id
          title = match.title
        }
        const windows = await listWindows(env, { timeoutMs: current.timeoutMs })
        const known = windows.find(window => window.id.toLowerCase() === windowId.toLowerCase())
        if (known) title = known.title
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_activate_window',
          args: { ...args, window_id: windowId, title_contains: title },
        })
        const activatedBy = await activateWindow(env, windowId, { timeoutMs: current.timeoutMs })
        invalidateObservation()
        return {
          id: windowId,
          title,
          activatedBy,
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_apps',
      description: [
        'List the GUI applications installed on this machine together with the ones that are currently running.',
        'Installed applications come from the XDG .desktop entries; running applications are matched by WM_CLASS.',
        'Use it to find the exact id or display name accepted by linux_launch_app and linux_activate_app.',
        'Read-only: it changes nothing.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '关键字过滤：对应用 id、显示名与 StartupWMClass 做不区分大小写的包含匹配。',
          },
          include_hidden: {
            type: 'boolean',
            description: '是否包含 NoDisplay / Hidden 的条目（默认 false）。',
          },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            applications: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  name_local: { type: 'string' },
                  exec: { type: 'string' },
                  icon: { type: 'string' },
                  terminal: { type: 'boolean' },
                  hidden: { type: 'boolean' },
                  running: { type: 'boolean' },
                  window_count: { type: 'integer' },
                  wm_class: { type: 'string' },
                },
                required: ['id', 'name', 'running', 'window_count'],
              },
            },
            running: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  instance: { type: 'string' },
                  wm_class: { type: 'string' },
                  entry_id: { type: 'string' },
                  entry_name: { type: 'string' },
                  window_count: { type: 'integer' },
                  windows: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string' },
                        title: { type: 'string' },
                      },
                    },
                  },
                },
                required: ['instance', 'wm_class', 'window_count'],
              },
            },
            counts: {
              type: 'object',
              properties: {
                installed: { type: 'integer' },
                running: { type: 'integer' },
              },
            },
          },
          required: ['applications', 'running', 'counts'],
        },
        render: (_args, value) => {
          const lines = value.applications.map(app =>
            `- ${app.id} | ${app.name_local || app.name}${app.running ? `（运行中，${app.window_count} 个窗口）` : ''}`,
          )
          return [
            {
              type: 'text',
              text: [
                `<installed>${value.counts.installed}</installed>`,
                `<running>${value.counts.running}</running>`,
                '<applications>',
                ...lines,
                '</applications>',
              ].join('\n'),
            },
          ]
        },
      },
      async execute(args) {
        const current = settings()
        const env = buildEnv(current)
        const entries = loadDesktopEntries(env)
        let windows = []
        try {
          windows = await listWindowsWithClass(env, { timeoutMs: current.timeoutMs })
        } catch {
          // 没有 wmctrl 时只列已安装应用
        }
        const groups = groupWindowsByClass(windows)
        const catalog = buildApplicationCatalog({
          entries,
          groups,
          query: typeof args.query === 'string' ? args.query : '',
          includeHidden: Boolean(args.include_hidden),
        })
        const applications = catalog.applications.map(app => ({
          id: app.id,
          name: app.name,
          name_local: app.nameLocal,
          exec: app.exec,
          icon: app.icon,
          terminal: app.terminal,
          hidden: app.hidden,
          running: app.running,
          window_count: app.windowCount,
          wm_class: app.wmClass,
        }))
        const running = catalog.running.map(group => ({
          instance: group.instance,
          wm_class: group.class,
          entry_id: group.entryId,
          entry_name: group.entryName,
          window_count: group.windowCount,
          windows: group.windows.map(win => ({ id: win.id, title: win.title })),
        }))
        return {
          applications,
          running,
          counts: {
            installed: applications.length,
            running: running.length,
          },
        }
      },
    },

    {
      name: 'linux_launch_app',
      description: [
        'Start a GUI application by the id or display name reported by linux_apps.',
        'The command is taken from the .desktop entry and executed directly, never through a shell.',
        'Requires a fresh linux_screenshot first, and needs approval like every other state-changing tool.',
        WRITE_SAFETY_NOTE,
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          app: {
            type: 'string',
            description: '应用 id 或显示名（不区分大小写），例如 "thunar"、"Thunar 文件管理器"、"chromium"。',
          },
          args: {
            type: 'array',
            items: { type: 'string' },
            description: '追加给应用的命令行参数（可选）。',
          },
          env: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: '额外注入的环境变量（可选），例如 {"LANG":"C.UTF-8"}。',
          },
        },
        required: ['app'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            app: { type: 'string' },
            name: { type: 'string' },
            command: { type: 'string' },
            argv: { type: 'array', items: { type: 'string' } },
            terminal: { type: 'boolean' },
            pid: { type: 'integer' },
            ambiguous: { type: 'boolean' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['app', 'name', 'command', 'argv', 'terminal', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已启动 ${value.name}（${value.app}）：${[value.command, ...value.argv].join(' ')}，pid=${value.pid ?? '未知'}${value.terminal ? '（经由终端模拟器）' : ''}。`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const query = requireText(args.app, 'app')
        const entries = loadDesktopEntries(env)
        const matched = findApp(entries, query)
        if (!matched.length) {
          throw new Error(`没有找到名为 "${query}" 的应用：请先用 linux_apps 查询可用的应用 id。`)
        }
        const entry = matched[0]
        const extraArgs = Array.isArray(args.args) ? args.args.map(String) : []
        const emulator = entry.terminal ? findTerminalEmulator(env) : ''
        const plan = buildLaunchPlan(entry, { args: extraArgs, emulator })
        if (plan.error) throw new Error(plan.error)

        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_launch_app',
          args: { ...args, app: entry.nameLocal || entry.name || entry.id },
        })

        // 图形应用通常依赖 D-Bus 会话总线；宿主进程未必继承得到，从运行中的桌面进程借一个。
        let launchEnv = env
        try {
          const windows = await listWindowsWithClass(env, { timeoutMs: current.timeoutMs })
          const pids = windows.map(win => win.pid).filter(pid => Number.isInteger(pid) && pid > 0)
          const busAddress = findSessionBusAddress({ env: process.env, pids })
          if (busAddress) launchEnv = { ...env, DBUS_SESSION_BUS_ADDRESS: busAddress }
        } catch {
          // 拿不到总线地址也照常启动
        }

        // 调用方可以再补几个环境变量（例如 LANG、GTK_THEME）。
        const extraEnv = args.env && typeof args.env === 'object' ? args.env : {}
        for (const [key, value] of Object.entries(extraEnv)) {
          if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
            launchEnv = { ...launchEnv, [key]: value }
          }
        }

        const result = launchApp(plan, { env: launchEnv })
        if (!result.ok) throw new Error(result.error)
        invalidateObservation()
        return {
          app: entry.id,
          name: entry.nameLocal || entry.name || entry.id,
          command: plan.command,
          argv: plan.argv,
          terminal: Boolean(plan.terminal),
          pid: result.pid,
          ambiguous: matched.length > 1,
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_activate_app',
      description: [
        'Focus an already running application, selected by the id or display name reported by linux_apps',
        '(optionally narrowed by a window title substring). Requires a fresh linux_screenshot first.'
        + WRITE_SAFETY_NOTE,
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          app: {
            type: 'string',
            description: '应用 id 或显示名（不区分大小写），例如 "chromium"、"code"。',
          },
          title_contains: {
            type: 'string',
            description: '窗口标题的子串（不区分大小写），用于在多个同名窗口中挑选。',
          },
        },
        required: ['app'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            app: { type: 'string' },
            id: { type: 'string' },
            title: { type: 'string' },
            activatedBy: { type: 'string' },
            candidates: { type: 'integer' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['app', 'id', 'title', 'activatedBy', 'candidates', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已激活 ${value.app} 的窗口 ${value.id} "${value.title}"（via ${value.activatedBy}，候选 ${value.candidates} 个）。`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const query = requireText(args.app, 'app')
        const entries = loadDesktopEntries(env)
        const windows = await listWindowsWithClass(env, { timeoutMs: current.timeoutMs })
        const groups = groupWindowsByClass(windows)
        const running = matchRunningGroups(groups, entries)

        const candidateIds = new Set(findApp(entries, query).map(entry => entry.id))
        const needle = query.toLowerCase()
        const matched = running.filter(group =>
          candidateIds.has(group.entryId)
          || group.instance.toLowerCase().includes(needle)
          || group.class.toLowerCase().includes(needle))
        if (!matched.length) {
          throw new Error(`没有找到正在运行的应用 "${query}"：先用 linux_apps 看看哪些应用在运行。`)
        }

        let candidates = matched.flatMap(group => group.windows)
        const titleNeedle = typeof args.title_contains === 'string' ? args.title_contains.trim().toLowerCase() : ''
        if (titleNeedle) {
          candidates = candidates.filter(win => String(win.title || '').toLowerCase().includes(titleNeedle))
          if (!candidates.length) {
            throw new Error(`应用 "${query}" 正在运行，但没有标题包含 "${args.title_contains}" 的窗口。`)
          }
        }

        const target = candidates[0]
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_activate_app',
          args: { ...args, app: target.title || query },
        })
        const activatedBy = await activateWindow(env, target.id, { timeoutMs: current.timeoutMs })
        invalidateObservation()
        return {
          app: query,
          id: target.id,
          title: target.title,
          activatedBy,
          candidates: candidates.length,
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_displays',
      description: [
        'List the monitors and video outputs of the X11 session with their geometry, physical size and primary flag.',
        'Read-only: it changes nothing.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            monitors: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  index: { type: 'integer' },
                  name: { type: 'string' },
                  primary: { type: 'boolean' },
                  width: { type: 'integer' },
                  height: { type: 'integer' },
                  width_mm: { type: 'integer' },
                  height_mm: { type: 'integer' },
                  x: { type: 'integer' },
                  y: { type: 'integer' },
                  outputs: { type: 'array', items: { type: 'string' } },
                },
                required: ['index', 'name', 'width', 'height'],
              },
            },
            outputs: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  connected: { type: 'boolean' },
                  primary: { type: 'boolean' },
                  width: { type: 'integer' },
                  height: { type: 'integer' },
                  x: { type: 'integer' },
                  y: { type: 'integer' },
                  modes: { type: 'array', items: { type: 'string' } },
                },
                required: ['name', 'connected'],
              },
            },
            count: { type: 'integer' },
          },
          required: ['monitors', 'outputs', 'count'],
        },
        render: (_args, value) => {
          const lines = value.monitors.map(monitor =>
            `- ${monitor.name}${monitor.primary ? '（主屏）' : ''} @ ${monitor.x},${monitor.y} ${monitor.width}x${monitor.height}${monitor.width_mm ? ` (${monitor.width_mm}x${monitor.height_mm} mm)` : ''}`)
          return [
            {
              type: 'text',
              text: [
                `<count>${value.count}</count>`,
                '<monitors>',
                ...lines,
                '</monitors>',
              ].join('\n'),
            },
          ]
        },
      },
      async execute() {
        const current = settings()
        const env = buildEnv(current)
        const { monitors, outputs } = await listDisplays(env, { timeoutMs: current.timeoutMs })
        return {
          monitors: monitors.map(monitor => ({
            index: monitor.index,
            name: monitor.name,
            primary: Boolean(monitor.primary),
            width: monitor.width,
            height: monitor.height,
            width_mm: monitor.widthMm ?? 0,
            height_mm: monitor.heightMm ?? 0,
            x: monitor.x,
            y: monitor.y,
            outputs: monitor.outputs ?? [],
          })),
          outputs: outputs.map(output => ({
            name: output.name,
            connected: Boolean(output.connected),
            primary: Boolean(output.primary),
            width: output.width ?? 0,
            height: output.height ?? 0,
            x: output.x ?? 0,
            y: output.y ?? 0,
            modes: output.modes ?? [],
          })),
          count: monitors.length,
        }
      },
    },

    {
      name: 'linux_set_window_frame',
      description: [
        'Move and/or resize a window, selected by window id (as returned by linux_windows: 0x01400004 on X11, {uuid} on KDE Wayland) or by a case-insensitive title substring.',
        'A maximized window is unmaximized first, because the window manager ignores geometry requests while maximized.',
        'Requires a fresh linux_screenshot first.'
        + WRITE_SAFETY_NOTE,
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          window_id: { type: 'string', description: '窗口 id（以 linux_windows 返回为准：X11 为 0x...，KDE Wayland 为 {uuid}）。' },
          title_contains: { type: 'string', description: '窗口标题的子串（不区分大小写）。' },
          x: { type: 'number', description: '新的左上角 X（屏幕绝对像素），需与 y 一起给。' },
          y: { type: 'number', description: '新的左上角 Y（屏幕绝对像素），需与 x 一起给。' },
          width: { type: 'number', description: '新的宽度（像素），需与 height 一起给。' },
          height: { type: 'number', description: '新的高度（像素），需与 width 一起给。' },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            window_id: { type: 'string' },
            title: { type: 'string' },
            before: {
              type: 'object',
              properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
              },
            },
            after: {
              type: 'object',
              properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
              },
            },
            unmaximized: { type: 'boolean' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['window_id', 'title', 'unmaximized', 'risks'],
        },
        render: (_args, value) => {
          const before = value.before ? `${value.before.x},${value.before.y} ${value.before.width}x${value.before.height}` : '未知'
          const after = value.after ? `${value.after.x},${value.after.y} ${value.after.width}x${value.after.height}` : '未知'
          return [
            {
              type: 'text',
              text: `窗口 ${value.window_id} "${value.title}"：${before} → ${after}${value.unmaximized ? '（已先解除最大化）' : ''}。`,
            },
          ]
        },
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)

        const hasX = Number.isFinite(args.x)
        const hasY = Number.isFinite(args.y)
        const hasWidth = Number.isFinite(args.width)
        const hasHeight = Number.isFinite(args.height)
        if (hasX !== hasY) throw new Error('x 与 y 必须同时提供')
        if (hasWidth !== hasHeight) throw new Error('width 与 height 必须同时提供')
        if (!hasX && !hasWidth) throw new Error('至少要提供 x+y 或 width+height 之一')

        let windowId = typeof args.window_id === 'string' ? args.window_id.trim() : ''
        let title = ''
        if (!windowId) {
          const needle = typeof args.title_contains === 'string' ? args.title_contains.trim() : ''
          if (!needle) throw new Error('需要 window_id 或 title_contains 之一')
          const windows = await listWindows(env, { timeoutMs: current.timeoutMs })
          const lower = needle.toLowerCase()
          const matches = windows.filter(win => String(win.title || '').toLowerCase().includes(lower))
          if (!matches.length) throw new Error(`没有标题包含 "${needle}" 的窗口`)
          windowId = matches[0].id
          title = matches[0].title
        }

        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_set_window_frame',
          args: { ...args, title_contains: title },
        })
        const result = await setWindowFrame(env, windowId, {
          x: hasX ? args.x : undefined,
          y: hasY ? args.y : undefined,
          width: hasWidth ? args.width : undefined,
          height: hasHeight ? args.height : undefined,
        }, { timeoutMs: current.timeoutMs })
        invalidateObservation()
        return {
          window_id: windowId,
          title: title || result.after?.title || '',
          before: result.before
            ? {
                x: result.before.x,
                y: result.before.y,
                width: result.before.width,
                height: result.before.height,
              }
            : null,
          after: result.after
            ? {
                x: result.after.x,
                y: result.after.y,
                width: result.after.width,
                height: result.after.height,
              }
            : null,
          unmaximized: Boolean(result.unmaximized),
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_verify_state',
      description: [
        'Assert the current state of the desktop: window titles, the focused window title, the window count,',
        'and whether the screen pixels changed since the last screenshot.',
        'Read-only: it changes nothing, and it does not refresh the observation gate.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          window_title_contains: { type: 'string', description: '期望存在标题包含该子串的窗口。' },
          active_title_contains: { type: 'string', description: '期望焦点窗口标题包含该子串。' },
          window_count: { type: 'integer', description: '期望的窗口数量。' },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            checks: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  passed: { type: 'boolean' },
                  expected: {},
                  actual: {},
                },
                required: ['name', 'passed'],
              },
            },
            summary: {
              type: 'object',
              properties: {
                total: { type: 'integer' },
                passed: { type: 'integer' },
                failed: { type: 'integer' },
                allPassed: { type: 'boolean' },
              },
            },
            screen_changed: {
              oneOf: [{ type: 'boolean' }, { type: 'null' }],
            },
            changed_ratio: {
              oneOf: [{ type: 'number' }, { type: 'null' }],
            },
            active: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
              },
            },
            window_count: { type: 'integer' },
          },
          required: ['checks', 'summary', 'screen_changed', 'window_count'],
        },
        render: (_args, value) => {
          const lines = value.checks.map(check => `- ${describeCheck(check)}`)
          const screen = value.screen_changed === null
            ? '画面未比较（需要先调用一次 linux_screenshot）'
            : `画面${value.screen_changed ? '已变化' : '未变化'}（差异比例 ${Number(value.changed_ratio ?? 0).toFixed(4)}）`
          return [
            {
              type: 'text',
              text: [
                `<result>${value.summary.allPassed ? '全部通过' : `${value.summary.failed} 项未通过`}</result>`,
                `<window_count>${value.window_count}</window_count>`,
                `<screen>${screen}</screen>`,
                '<checks>',
                ...lines,
                '</checks>',
              ].join('\n'),
            },
          ]
        },
      },
      async execute(args) {
        const current = settings()
        const env = buildEnv(current)
        const windows = await listWindows(env, { timeoutMs: current.timeoutMs })
        let active = null
        try {
          active = await activeWindow(env, { timeoutMs: current.timeoutMs })
        } catch {
          active = null
        }

        const checks = buildWindowChecks({
          windows,
          active,
          expected: {
            windowTitleContains: typeof args.window_title_contains === 'string' ? args.window_title_contains : undefined,
            activeTitleContains: typeof args.active_title_contains === 'string' ? args.active_title_contains : undefined,
            windowCount: Number.isFinite(args.window_count) ? Math.round(args.window_count) : undefined,
          },
        })

        // 画面变化：与上一次观察的指纹比较。指纹只在 linux_screenshot 时采集，
        // 这里只做比对并把新指纹写回基线，不会放开写操作的观察门禁。
        let screenChanged = null
        let changedRatio = null
        const observation = getObservation()
        if (observation?.fingerprint) {
          try {
            const region = observation.fingerprintRegion ?? undefined
            const shot = await captureScreen(env, { region, timeoutMs: current.timeoutMs })
            const currentFingerprint = await captureFingerprint(env, shot.data, { timeoutMs: current.timeoutMs })
            const diff = compareFingerprints(observation.fingerprint, currentFingerprint)
            if (diff) {
              screenChanged = diff.changed
              changedRatio = diff.changedRatio
            }
            updateFingerprint(currentFingerprint, observation.fingerprintRegion ?? null)
          } catch {
            // 画面比较失败不影响窗口断言
          }
        }

        return {
          checks,
          summary: evaluateChecks(checks),
          screen_changed: screenChanged,
          changed_ratio: changedRatio,
          active: active ? { id: active.id, title: active.title } : null,
          window_count: windows.length,
        }
      },
    },

    {
      name: 'linux_app_state',
      description: [
        'Read the accessibility (AX) tree of the running GUI applications: every control with its role,',
        'name, state flags, screen coordinates and text content.',
        'Use it to find a control by name or role instead of guessing pixel coordinates on the screenshot;',
        'the box field can be fed straight into linux_click.',
        'Requires the AT-SPI dependencies (at-spi2-core, libatk-adaptor) and the target application',
        'must have been started after those were installed.',
        'Read-only: it changes nothing.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          app: {
            type: 'string',
            description: '应用名的子串（不区分大小写）；不填则返回无障碍总线上的全部应用。',
          },
          role: {
            type: 'string',
            description: '只返回该角色的控件，例如 "push button"、"text"、"entry"。',
          },
          name_contains: {
            type: 'string',
            description: '只返回名称、描述或文本包含该子串（不区分大小写）的控件。',
          },
          max_depth: {
            type: 'integer',
            description: `树的深度上限（默认 ${DEFAULT_MAX_DEPTH}，最大 20）。`,
          },
          summary: {
            type: 'boolean',
            description: '只返回每个应用与每种角色的控件数量，不逐个列出控件（树很大时用这个先摸清结构）。',
          },
          limit: {
            type: 'integer',
            description: '最多返回多少个控件（可选，默认不限）。',
          },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            apps: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  pid: { type: 'integer' },
                  nodes: { type: 'array' },
                },
                required: ['name', 'pid'],
              },
            },
            nodes: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  role: { type: 'string' },
                  name: { type: 'string' },
                  description: { type: 'string' },
                  states: { type: 'array', items: { type: 'string' } },
                  box: {
                    oneOf: [
                      {
                        type: 'object',
                        properties: {
                          x: { type: 'integer' },
                          y: { type: 'integer' },
                          width: { type: 'integer' },
                          height: { type: 'integer' },
                        },
                      },
                      { type: 'null' },
                    ],
                  },
                  text: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                  editable: { type: 'boolean' },
                  actions: { type: 'array' },
                  path: { type: 'string' },
                },
                required: ['role', 'name', 'editable', 'path'],
              },
            },
            counts: {
              type: 'object',
              properties: {
                apps: { type: 'integer' },
                nodes: { type: 'integer' },
              },
            },
            roles: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  role: { type: 'string' },
                  count: { type: 'integer' },
                },
              },
            },
            summary: {
              type: 'boolean',
            },
          },
          required: ['apps', 'nodes', 'counts'],
        },
        render: (_args, value) => {
          if (value.summary) {
            const lines = []
            for (const app of value.apps ?? []) {
              const roles = (app.roles ?? []).map(entry => `${entry.role}×${entry.count}`).join('，')
              lines.push(`- ${app.name} (pid ${app.pid})：${app.count ?? 0} 个控件${roles ? ` — ${roles}` : ''}`)
            }
            return [
              {
                type: 'text',
                text: [
                  `<apps>${value.counts.apps}</apps>`,
                  `<nodes>${value.counts.nodes}</nodes>`,
                  '<roles>',
                  ...(value.roles ?? []).map(entry => `- ${entry.role}: ${entry.count}`),
                  '</roles>',
                  ...lines,
                ].join('\n'),
              },
            ]
          }
          const lines = value.nodes.map(node => {
            const box = nodeBox(node)
            const position = box ? `@${box.x},${box.y} ${box.width}x${box.height}` : '无坐标'
            const text = typeof node.text === 'string' && node.text.length > 0
              ? ` 文本=${JSON.stringify(node.text)}`
              : ''
            const editable = node.editable ? ' 可编辑' : ''
            return `- ${node.role} "${node.name || node.description || ''}" ${position}${editable}${text}`
          })
          return [
            {
              type: 'text',
              text: [
                `<apps>${value.counts.apps}</apps>`,
                `<nodes>${value.counts.nodes}</nodes>`,
                '<controls>',
                ...lines,
                '</controls>',
              ].join('\n'),
            },
          ]
        },
      },
      async execute(args) {
        const current = settings()
        const env = buildEnv(current)
        const maxDepth = Number.isFinite(args.max_depth)
          ? Math.min(Math.max(Math.round(args.max_depth), 1), 20)
          : DEFAULT_MAX_DEPTH

        const a11yEnv = await buildA11yEnvironment(current, env)
        let response
        try {
          response = await runA11y(a11yEnv, buildA11yRequest('tree', { maxDepth }), {
            timeoutMs: current.timeoutMs,
            scriptPath: ATSPI_SCRIPT_PATH,
          })
        } catch (error) {
          throw translateA11yError(error)
        }

        const appFilter = typeof args.app === 'string' ? args.app.trim().toLowerCase() : ''
        const roleFilter = typeof args.role === 'string' ? args.role.trim() : ''
        const nameFilter = typeof args.name_contains === 'string' ? args.name_contains.trim() : ''
        const summaryOnly = Boolean(args.summary)
        const limit = Number.isFinite(args.limit)
          ? Math.max(Math.round(args.limit), 1)
          : Infinity

        const apps = []
        const nodes = []
        const roleCounts = new Map()
        for (const app of Array.isArray(response.apps) ? response.apps : []) {
          if (appFilter && !String(app.name ?? '').toLowerCase().includes(appFilter)) continue
          const tree = trimTree(app.nodes, maxDepth)
          const matched = collectNodes(tree, {
            role: roleFilter,
            nameContains: nameFilter,
            maxDepth,
          })
          if (summaryOnly) {
            const perRole = new Map()
            for (const node of matched) {
              const role = String(node.role ?? '')
              perRole.set(role, (perRole.get(role) ?? 0) + 1)
              roleCounts.set(role, (roleCounts.get(role) ?? 0) + 1)
            }
            apps.push({
              name: app.name,
              pid: app.pid,
              count: matched.length,
              roles: [...perRole.entries()]
                .map(([role, count]) => ({ role, count }))
                .sort((a, b) => b.count - a.count),
            })
            continue
          }
          apps.push({ name: app.name, pid: app.pid, nodes: matched })
          nodes.push(...matched)
        }

        const trimmedNodes = summaryOnly ? [] : nodes.slice(0, limit)

        return {
          apps,
          nodes: trimmedNodes,
          roles: [...roleCounts.entries()]
            .map(([role, count]) => ({ role, count }))
            .sort((a, b) => b.count - a.count),
          counts: {
            apps: apps.length,
            nodes: summaryOnly
              ? apps.reduce((total, app) => total + (app.count ?? 0), 0)
              : trimmedNodes.length,
          },
          summary: summaryOnly,
        }
      },
    },

    {
      name: 'linux_set_value',
      description: [
        'Write text directly into an editable control of a running GUI application, located by role and/or',
        'name through the accessibility tree (see linux_app_state).',
        'Unlike linux_type this does not simulate keystrokes: the control content is replaced at once.',
        'Requires the AT-SPI dependencies (at-spi2-core, libatk-adaptor) and a fresh linux_screenshot first.'
        + WRITE_SAFETY_NOTE,
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          value: {
            type: 'string',
            description: '要写入控件的文本内容。',
          },
          app: {
            type: 'string',
            description: '应用名的子串（不区分大小写）；不填则取第一个已注册的应用。',
          },
          role: {
            type: 'string',
            description: '目标控件的角色，例如 "text"、"entry"。',
          },
          name_contains: {
            type: 'string',
            description: '目标控件名称、描述或文本中包含的子串（不区分大小写）。',
          },
          pid: { type: 'integer', description: '同名应用有多个进程时用 pid 指定（linux_app_state 输出里有）。' },
          window_title: { type: 'string', description: '只在标题包含该子串的顶层窗口里找。' },
        },
        required: ['value'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            app: { type: 'string' },
            role: { type: 'string' },
            name: { type: 'string' },
            path: { type: 'string' },
            before: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            after: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            changed: { type: 'boolean' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['app', 'role', 'name', 'before', 'after', 'changed', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已把应用「${value.app}」的 ${value.role} 控件${value.name ? `「${value.name}」` : ''} 的值设为 ${JSON.stringify(value.after ?? '')}${value.changed ? '' : '（内容未发生变化）'}。`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const value = typeof args.value === 'string' ? args.value : ''
        const role = typeof args.role === 'string' ? args.role.trim() : ''
        const nameContains = typeof args.name_contains === 'string' ? args.name_contains.trim() : ''
        const appFilter = typeof args.app === 'string' ? args.app.trim() : ''

        // 定位阶段：先把控件树读出来，在 Node 侧按角色/名称挑出目标控件。
        const a11yEnv = await buildA11yEnvironment(current, env)
        let response
        try {
          response = await runA11y(a11yEnv, buildA11yRequest('tree', { maxDepth: DEFAULT_MAX_DEPTH }), {
            timeoutMs: current.timeoutMs,
            scriptPath: ATSPI_SCRIPT_PATH,
          })
        } catch (error) {
          throw translateA11yError(error)
        }

        const apps = Array.isArray(response.apps) ? response.apps : []
        const wanted = appFilter.toLowerCase()
        const pidFilter = Number.isInteger(args.pid) ? args.pid : 0
        const titleFilter = typeof args.window_title === 'string' ? args.window_title.trim().toLowerCase() : ''
        const frameTitles = app => [].concat(app.nodes ?? []).flatMap(root => root.role === 'application' ? (root.children ?? []) : [root]).map(f => String(f.name ?? ''))
        let candidates = wanted
          ? apps.filter(app => String(app.name ?? '').toLowerCase().includes(wanted))
          : apps
        if (pidFilter) candidates = candidates.filter(app => app.pid === pidFilter)
        if (titleFilter) {
          candidates = candidates
            .map(app => {
              const keep = root => root && root.role === 'application'
                ? { ...root, children: (root.children ?? []).filter(f => String(f.name ?? '').toLowerCase().includes(titleFilter)) }
                : root
              return { ...app, nodes: Array.isArray(app.nodes) ? app.nodes.map(keep) : keep(app.nodes) }
            })
            .filter(app => frameTitles(app).some(t => t.toLowerCase().includes(titleFilter)))
        }
        if (candidates.length > 1 && (wanted || titleFilter)) {
          throw new Error(
            `「${appFilter || titleFilter}」匹配到 ${candidates.length} 个应用进程，为免写错窗口没有执行。请加 pid 或 window_title 指定：\n`
            + candidates.map(app => `- ${app.name} pid=${app.pid} 窗口：${frameTitles(app).join(' / ') || '无'}`).join('\n'),
          )
        }
        if (!candidates.length) {
          throw new Error(
            `没有找到应用「${appFilter}」：它可能没有注册到无障碍总线（安装依赖后需要重启该应用）。`,
          )
        }

        let target = null
        let targetApp = null
        for (const app of candidates) {
          const nodes = collectNodes(trimTree(app.nodes, DEFAULT_MAX_DEPTH), {
            role,
            nameContains,
            maxDepth: DEFAULT_MAX_DEPTH,
          })
          const picked = pickEditableNode(nodes, { role, nameContains })
          if (picked) {
            target = picked
            targetApp = app
            break
          }
        }
        if (!target) {
          throw new Error(
            `没有找到可编辑的控件（role=${role || '不限'}，name 包含 "${nameContains}"）：` +
            '先用 linux_app_state 看看有哪些控件。',
          )
        }

        // 写入属于写操作：先过观察门禁、作用域与审批。
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_set_value',
          args: { ...args, role, name_contains: nameContains },
        })

        let result
        try {
          result = await runA11y(
            a11yEnv,
            buildA11yRequest('setValue', {
              app: targetApp.name,
              pid: targetApp.pid,
              path: target.path,
              value,
            }),
            { timeoutMs: current.timeoutMs, scriptPath: ATSPI_SCRIPT_PATH },
          )
        } catch (error) {
          throw translateA11yError(error)
        }

        invalidateObservation()
        return {
          app: targetApp.name,
          role: result.role ?? target.role,
          name: result.name ?? target.name,
          path: target.path,
          before: result.before ?? null,
          after: result.after ?? null,
          changed: Boolean(result.changed),
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_app_action',
      description: [
        'Press a button / menu item / link / checkbox of a running GUI application through the accessibility',
        'tree (AT-SPI), without moving the mouse or touching the keyboard: it works on windows that are',
        'covered or not focused and never fights the user for the pointer. Locate the control with',
        'linux_app_state first (role + name). Exact name matches win over substring matches.',
        'If the control exposes no AT-SPI action, the error returns its screen box so you can fall back to',
        'linux_click (space="screen") at the box centre. Requires a fresh linux_screenshot first.'
        + WRITE_SAFETY_NOTE,
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '应用名的子串（不区分大小写），见 linux_app_state 输出。' },
          role: { type: 'string', description: '控件角色，例如 "button"、"push button"、"menu item"、"check box"、"link"。' },
          name_contains: { type: 'string', description: '控件名称包含的子串（不区分大小写）；完全相同的名称优先。' },
          index: { type: 'integer', minimum: 0, description: '同名控件有多个时取第几个（从 0 开始），默认 0。' },
          action: { type: 'string', description: '动作名，例如 "click"、"press"、"toggle"、"activate"；不填用默认动作。' },
          pid: { type: 'integer', description: '同名应用有多个进程时用 pid 指定。' },
          window_title: { type: 'string', description: '只在标题包含该子串的顶层窗口里找。' },
        },
        required: ['app', 'name_contains'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            app: { type: 'string' },
            role: { type: 'string' },
            name: { type: 'string' },
            path: { type: 'string' },
            action: { type: 'string' },
            performed: { type: 'boolean' },
            available: { type: 'array', items: { type: 'string' } },
            box: { oneOf: [{ type: 'object' }, { type: 'null' }] },
            candidates: { type: 'integer' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['app', 'role', 'name', 'action', 'performed', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已对「${value.app}」的 ${value.role}「${value.name}」执行 ${value.action || '默认动作'}`
              + `${value.performed ? '' : '（应用报告未执行成功，请截图确认）'}`
              + `${value.candidates > 1 ? `；同名候选共 ${value.candidates} 个，用的是第 ${value.index ?? 0} 个` : ''}。`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const appFilter = typeof args.app === 'string' ? args.app.trim() : ''
        const role = typeof args.role === 'string' ? args.role.trim() : ''
        const nameContains = typeof args.name_contains === 'string' ? args.name_contains.trim() : ''
        const index = Number.isInteger(args.index) && args.index >= 0 ? args.index : 0
        const wantedAction = typeof args.action === 'string' ? args.action.trim() : ''
        if (!nameContains) throw new Error('name_contains 不能为空：先用 linux_app_state 查到控件名称。')

        const a11yEnv = await buildA11yEnvironment(current, env)
        const call = async (op, params) => {
          try {
            return await runA11y(a11yEnv, buildA11yRequest(op, params), { timeoutMs: current.timeoutMs, scriptPath: ATSPI_SCRIPT_PATH })
          } catch (error) {
            throw translateA11yError(error)
          }
        }
        const found = await call('find', { app: appFilter, pid: Number.isInteger(args.pid) ? args.pid : 0, role, nameContains, limit: 50 })
        if (found.ok === false) throw new Error(found.error || 'AT-SPI 查找失败')
        const pidFilter = Number.isInteger(args.pid) ? args.pid : 0
        const titleFilter = typeof args.window_title === 'string' ? args.window_title.trim().toLowerCase() : ''
        const matches = (Array.isArray(found.matches) ? found.matches : [])
          .filter(m => !pidFilter || m.pid === pidFilter)
          .filter(m => !titleFilter || String(m.frame ?? '').toLowerCase().includes(titleFilter))
        const procs = [...new Map(matches.map(m => [m.pid, m])).values()]
        if (procs.length > 1) {
          throw new Error(
            `「${nameContains}」在 ${procs.length} 个应用进程里都有，为免点错窗口没有执行。请加 pid 或 window_title 指定：\n`
            + procs.map(m => `- ${m.app} pid=${m.pid} 窗口：${m.frame || '未知'}`).join('\n'),
          )
        }
        const want = nameContains.toLowerCase()
        const visible = m => !m.box || (m.box.width > 0 && m.box.height > 0)
        const ranked = [
          ...matches.filter(m => m.name.toLowerCase() === want && visible(m)),
          ...matches.filter(m => m.name.toLowerCase() !== want && visible(m)),
          ...matches.filter(m => !visible(m)),
        ]
        if (!ranked.length) {
          throw new Error(`应用「${appFilter}」里没有找到名称包含「${nameContains}」的${role ? ` ${role}` : ''}控件：先用 linux_app_state 看看有哪些控件。`)
        }
        const target = ranked[Math.min(index, ranked.length - 1)]

        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_app_action',
          args: { ...args, role: role || target.role, name_contains: nameContains },
        })

        const box = target.box
        const hint = box && box.width > 0
          ? `；可改用 linux_click space="screen" x=${Math.round(box.x + box.width / 2)} y=${Math.round(box.y + box.height / 2)}`
          : ''
        let result
        try {
          result = await call('action', { pid: target.pid, path: target.path, action: wantedAction })
        } catch (error) {
          throw new Error(`${error.message}${hint}`)
        }
        if (result.ok === false) throw new Error(`${result.error}${hint}`)
        invalidateObservation()
        return {
          app: target.app,
          role: result.role || target.role,
          name: result.name || target.name,
          path: target.path,
          action: result.action ?? wantedAction,
          performed: Boolean(result.performed),
          available: result.available ?? [],
          box: target.box ?? null,
          candidates: ranked.length,
          index: Math.min(index, ranked.length - 1),
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_browser_launch',
      description: [
        'Start a dedicated Chromium/Chrome instance for automation and open a URL in it.',
        'The instance runs with --force-renderer-accessibility and an isolated profile, so the page is',
        'readable through the AT-SPI accessibility tree. No CDP / remote debugging port is used.',
        'The launched instance is remembered and becomes the default target of the other linux_browser_* tools.',
        WRITE_SAFETY_NOTE,
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: '要打开的网址（可选）。',
          },
          binary: {
            type: 'string',
            description: '浏览器可执行文件名或路径（可选，默认自动探测 chromium / chrome）。',
          },
          profile_dir: {
            type: 'string',
            description: '独立 profile 目录（可选，默认使用插件自己的专用目录）。',
          },
          extra_args: {
            type: 'array',
            items: { type: 'string' },
            description: '追加的命令行参数（可选）。',
          },
          no_sandbox: {
            type: 'boolean',
            description: '是否加 --no-sandbox（可选）。',
          },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            pid: { type: 'integer' },
            binary: { type: 'string' },
            profile_dir: { type: 'string' },
            url: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            registered: { type: 'boolean' },
            reused: { type: 'boolean' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['pid', 'binary', 'profile_dir', 'url', 'registered', 'reused', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已启动浏览器专用实例（${value.binary}，pid=${value.pid ?? '未知'}）${value.url ? ` 并打开 ${value.url}` : ''}。`
              + `${value.reused ? '复用了该 profile 已在运行的实例。' : ''}`
              + `无障碍树注册：${value.registered ? '已就绪' : '超时未就绪'}。`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const url = typeof args.url === 'string' ? args.url.trim() : ''

        // 启动浏览器会新建窗口：不受已有窗口白名单限制，但仍要审批。
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_browser_launch',
          args: { ...args, url },
          requireObservation: false,
          observation: null,
          ignoreScope: true,
        })

        const binary = findBrowserBinary(env, typeof args.binary === 'string' ? args.binary.trim() : '')
        if (!binary) {
          throw new Error(
            `找不到可用的浏览器可执行文件（尝试过 ${BROWSER_BINARIES.join(' / ')}）：`
            + '请先安装 chromium，或用 binary 参数指定可执行文件路径。',
          )
        }
        const profileDir = (typeof args.profile_dir === 'string' ? args.profile_dir.trim() : '') || defaultProfileDir(env)
        const plan = buildBrowserLaunchPlan({
          binary: binary.path,
          profileDir,
          url,
          extraArgs: Array.isArray(args.extra_args) ? args.extra_args.map(String) : [],
          noSandbox: Boolean(args.no_sandbox),
        })
        if (plan.error) throw new Error(plan.error)

        // Chromium 要通过 D-Bus 会话总线找到 a11y 总线：地址得从桌面进程借。
        let launchEnv = env
        try {
          const windows = await listWindowsWithClass(env, { timeoutMs: current.timeoutMs })
          const pids = windows.map(win => win.pid).filter(pid => Number.isInteger(pid) && pid > 0)
          launchEnv = buildBrowserEnv(current, env, pids)
        } catch {
          // 借不到就照常启动：脚本会如实报告注册失败
        }

        // 记录启动前已经在总线上的浏览器实例，用来识别「哪个是新起来的那个」。
        const a11yEnv = await buildA11yEnvironment(current, env)
        let beforePids = []
        let existing = null
        try {
          const apps = await listA11yApps(a11yEnv, current.timeoutMs)
          beforePids = apps.filter(isBrowserApp).map(app => Number(app.pid)).filter(pid => pid > 0)
          // 同一个 profile 目录只能有一个实例在跑：已经在用就直接复用，
          // 否则第二次启动会被 Chromium 转交给老实例，AX 总线上根本不会多出新 pid。
          existing = findBrowserInstanceByProfile(apps, profileDir)
        } catch {
          // 总线暂时不可用也没关系
        }

        let pid = 0
        let registered = false
        let reused = false
        if (existing) {
          pid = Number(existing.pid)
          registered = true
          reused = true
        } else {
          // 同一个 profile 目录如果被一个「没开无障碍」的实例占着，
          // 新进程会被它转交后直接退出，总线上永远不会多出新 pid。
          const busy = findProcessByProfile(profileDir)
          if (busy && !busy.accessible) {
            throw new Error(
              `profile 目录 ${profileDir} 已被一个没开 --force-renderer-accessibility 的浏览器实例占用`
              + `（pid ${busy.pid}）：读不到它的网页内容。请先关掉那个实例，或用 profile_dir 指定另一个目录。`,
            )
          }
          const spawned = spawnBrowser(plan, launchEnv)
          if (!spawned.ok) throw new Error(spawned.error)

          const registration = await waitForBrowserRegistration(
            a11yEnv,
            spawned.pid,
            beforePids,
            current.timeoutMs,
          )
          pid = registration.ok ? registration.pid : spawned.pid
          registered = registration.ok
        }

        // 已经有一个实例在跑时，再给 URL 就直接把那个页面打开。
        if (url && reused) {
          await navigateBrowser(a11yEnv, launchEnv, {
            pid,
            url,
            timeoutMs: current.timeoutMs,
          })
        }

        writeBrowserState({
          pid,
          profileDir,
          url,
          binary: binary.path,
          launchedAt: new Date().toISOString(),
        }, env)
        invalidateObservation()

        return {
          pid,
          binary: binary.path,
          profile_dir: profileDir,
          url: url || null,
          registered,
          reused,
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_browser_state',
      description: [
        'Read the current page of a browser instance through the AT-SPI accessibility tree',
        '(no CDP, no screenshots): title, URL, links, buttons, input fields and the visible text.',
        'Use it to find out what is on the page before clicking or typing.',
        'Target instance defaults to the one started by linux_browser_launch.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          pid: {
            type: 'integer',
            description: '浏览器实例的进程号（可选，默认用 linux_browser_launch 启动的那个）。',
          },
          app: {
            type: 'string',
            description: 'AX 应用名的子串（可选，通常都是 "Chromium"）。',
          },
          max_depth: {
            type: 'integer',
            description: 'AX 树深度上限（可选，1-20，默认 20）。',
          },
          text_limit: {
            type: 'integer',
            description: '正文最大字符数（可选，默认 1200）。',
          },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            pid: { type: 'integer' },
            title: { type: 'string' },
            url: { type: 'string' },
            window_title: { type: 'string' },
            links: { type: 'array', items: { type: 'object' } },
            buttons: { type: 'array', items: { type: 'object' } },
            inputs: { type: 'array', items: { type: 'object' } },
            text: { type: 'string' },
          },
          required: ['pid', 'title', 'url', 'window_title', 'links', 'buttons', 'inputs', 'text'],
        },
        render: (_args, value) => {
          const lines = [
            `标题：${value.title || '（未知）'}`,
            `地址：${value.url || '（未知）'}`,
            `链接 ${value.links.length} / 按钮 ${value.buttons.length} / 输入框 ${value.inputs.length}`,
          ]
          for (const item of value.links.slice(0, 20)) {
            lines.push(`- link "${item.name || '(无名称)'}"`)
          }
          for (const item of value.buttons.slice(0, 20)) {
            lines.push(`- button "${item.name || item.description || '(无名称)'}"`)
          }
          for (const item of value.inputs.slice(0, 20)) {
            lines.push(`- input "${item.name || item.description || '(无名称)'}"`)
          }
          if (value.text) lines.push(`正文：${value.text.slice(0, 600)}`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) {
        const current = settings()
        const env = buildEnv(current)
        const { session } = await resolveBrowserContext(current, env, args)
        const summary = summarizePage(session.tree, {
          textLimit: Number.isFinite(Number(args.text_limit))
            ? Math.max(Math.min(Math.round(Number(args.text_limit)), 0), 4000)
            : 1200,
        })
        const window = await browserWindowTitle(env, session.pid, current.timeoutMs)
        return {
          pid: session.pid,
          title: summary.title,
          url: summary.url,
          window_title: window?.title ?? '',
          links: compactElements(summary.links, 60),
          buttons: compactElements(summary.buttons, 60),
          inputs: compactElements(summary.inputs, 40),
          text: summary.text,
        }
      },
    },

    {
      name: 'linux_browser_click',
      description: [
        'Click a control on the current web page, located by role and/or name in the accessibility tree',
        '(see linux_browser_state). The AT-SPI action is used when the control exposes one',
        '(links are jumped, buttons pressed); otherwise the control is clicked by coordinates.',
        'No CDP is involved.',
        WRITE_SAFETY_NOTE,
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          role: {
            type: 'string',
            description: '控件角色，例如 "link"、"push button"。不填则匹配所有可点击角色。',
          },
          name_contains: {
            type: 'string',
            description: '控件名称、描述或文本中包含的子串（不区分大小写）。',
          },
          exact: {
            type: 'boolean',
            description: '是否要求名称完全相等（可选）。',
          },
          index: {
            type: 'integer',
            description: '命中多个时取第几个（可选，从 0 开始）。',
          },
          pid: {
            type: 'integer',
            description: '浏览器实例的进程号（可选）。',
          },
          app: {
            type: 'string',
            description: 'AX 应用名的子串（可选）。',
          },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            pid: { type: 'integer' },
            role: { type: 'string' },
            name: { type: 'string' },
            path: { type: 'string' },
            action: { type: 'string' },
            method: { type: 'string' },
            box: { oneOf: [{ type: 'object' }, { type: 'null' }] },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['pid', 'role', 'name', 'path', 'action', 'method', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已点击 ${value.role} "${value.name || '(无名称)'}"（方式：${value.method}${value.action ? ` / ${value.action}` : ''}）。`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const role = typeof args.role === 'string' ? args.role.trim() : ''
        const nameContains = typeof args.name_contains === 'string' ? args.name_contains.trim() : ''
        const { a11yEnv, session } = await resolveBrowserContext(current, env, args)

        const located = locateClickable(session.tree, {
          role,
          nameContains,
          exact: Boolean(args.exact),
          index: Number.isInteger(args.index) ? Number(args.index) : undefined,
        })
        const node = requireLocated(located, '可点击控件')

        // 作用域与风险判定用浏览器窗口标题，而不是截图里的窗口。
        const window = await browserWindowTitle(env, session.pid, current.timeoutMs)
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_browser_click',
          args: { ...args, role, name_contains: nameContains },
          requireObservation: false,
          observation: window?.title ? { label: window.title } : null,
        })

        const action = preferredActionOf(node)
        let method = 'atspi-action'
        if (action) {
          const result = await performNodeAction(a11yEnv, session.pid, node.path, action, current.timeoutMs)
          if (!result?.performed) {
            throw new Error(
              `点击失败：控件 ${node.role} "${node.name || '(无名称)'}" 的动作 ${action} 没有生效`
              + `（${result?.error ?? '未知原因'}）。`,
            )
          }
        } else {
          const point = centerOf(node)
          if (!point) {
            throw new Error(
              `控件 ${node.role} "${node.name || '(无名称)'}" 既没有可用的 AT-SPI 动作，也没有有效坐标：`
              + '请改用 name_contains 精确定位，或改用 linux_type 直接向输入框键入。',
            )
          }
          await focusBrowserWindow(env, session.pid, current.timeoutMs)
          await clickPoint(env, point, current.timeoutMs)
          method = 'coordinate'
        }

        invalidateObservation()
        return {
          pid: session.pid,
          role: String(node.role ?? ''),
          name: String(node.name ?? ''),
          path: String(node.path ?? ''),
          action: action || '',
          method,
          box: boxOf(node),
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_browser_type',
      description: [
        'Type text into an input field on the current web page, located by role and/or name in the',
        'accessibility tree (see linux_browser_state). The field is focused through AT-SPI and the text',
        'is really typed through XTEST, because Chromium web fields do not expose a settable text value.',
        'No CDP is involved.',
        WRITE_SAFETY_NOTE,
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: '要输入的文本。',
          },
          role: {
            type: 'string',
            description: '控件角色，例如 "entry"、"search box"。不填则匹配所有可输入角色。',
          },
          name_contains: {
            type: 'string',
            description: '控件名称、描述或文本中包含的子串（不区分大小写）。',
          },
          exact: {
            type: 'boolean',
            description: '是否要求名称完全相等（可选）。',
          },
          index: {
            type: 'integer',
            description: '命中多个时取第几个（可选，从 0 开始）。',
          },
          clear: {
            type: 'boolean',
            description: '输入前是否先全选覆盖原有内容（可选，默认 true）。',
          },
          submit: {
            type: 'boolean',
            description: '输入后是否按回车提交（可选，默认 false）。',
          },
          pid: {
            type: 'integer',
            description: '浏览器实例的进程号（可选）。',
          },
          app: {
            type: 'string',
            description: 'AX 应用名的子串（可选）。',
          },
        },
        required: ['text'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            pid: { type: 'integer' },
            role: { type: 'string' },
            name: { type: 'string' },
            path: { type: 'string' },
            typed: { type: 'integer' },
            clear: { type: 'boolean' },
            submit: { type: 'boolean' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['pid', 'role', 'name', 'path', 'typed', 'clear', 'submit', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已向 ${value.role} "${value.name || '(无名称)'}" 输入 ${value.typed} 个字符`
              + `${value.clear ? '（先全选覆盖）' : ''}${value.submit ? '，并按回车提交' : ''}。`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const text = typeof args.text === 'string' ? args.text : ''
        const role = typeof args.role === 'string' ? args.role.trim() : ''
        const nameContains = typeof args.name_contains === 'string' ? args.name_contains.trim() : ''
        const clear = args.clear === undefined ? true : Boolean(args.clear)
        const submit = Boolean(args.submit)
        const { a11yEnv, session } = await resolveBrowserContext(current, env, args)

        const located = locateInput(session.tree, {
          role,
          nameContains,
          exact: Boolean(args.exact),
          index: Number.isInteger(args.index) ? Number(args.index) : undefined,
        })
        const node = requireLocated(located, '输入框')

        const window = await browserWindowTitle(env, session.pid, current.timeoutMs)
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_browser_type',
          args: { ...args, text, role, name_contains: nameContains },
          requireObservation: false,
          observation: window?.title ? { label: window.title } : null,
        })

        // 先把 X 焦点放到浏览器窗口，再让 AT-SPI 把焦点交给具体输入框。
        await focusBrowserWindow(env, session.pid, current.timeoutMs)
        const focused = await focusNode(a11yEnv, session.pid, node.path, current.timeoutMs)
        if (focused && focused.focused === false) {
          throw new Error(
            `无法把焦点交给输入框 ${node.role} "${node.name || '(无名称)'}"：`
            + '该控件可能不可编辑（Chromium 的网页输入框常常不支持 AT-SPI 聚焦）。',
          )
        }
        await typeIntoFocus(env, text, { clear, submit }, current.timeoutMs)

        invalidateObservation()
        return {
          pid: session.pid,
          role: String(node.role ?? ''),
          name: String(node.name ?? ''),
          path: String(node.path ?? ''),
          typed: text.length,
          clear,
          submit,
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_browser_navigate',
      description: [
        'Navigate the browser instance to a URL. The address bar is focused through AT-SPI and the URL',
        'is typed and submitted through XTEST. No CDP is involved.',
        WRITE_SAFETY_NOTE,
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: '要导航到的网址。',
          },
          pid: {
            type: 'integer',
            description: '浏览器实例的进程号（可选）。',
          },
          app: {
            type: 'string',
            description: 'AX 应用名的子串（可选）。',
          },
        },
        required: ['url'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            pid: { type: 'integer' },
            url: { type: 'string' },
            title: { type: 'string' },
            final_url: { type: 'string' },
            risks: { type: 'array', items: { type: 'string' } },
          },
          required: ['pid', 'url', 'title', 'final_url', 'risks'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已导航到 ${value.url}。${value.final_url ? `当前地址：${value.final_url}` : ''}`,
          },
        ],
      },
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)
        const url = requireText(args.url, 'url')
        const { a11yEnv, session } = await resolveBrowserContext(current, env, args)

        const addressBar = locateAddressBar(session.tree)
        if (!addressBar) {
          throw new Error(
            '找不到地址栏：无法定位可输入的地址栏控件。'
            + '请确认目标实例是带 --force-renderer-accessibility 启动的浏览器。',
          )
        }

        const window = await browserWindowTitle(env, session.pid, current.timeoutMs)
        const guarded = await guardAction(ctx, current, execCtx, {
          toolName: 'linux_browser_navigate',
          args: { ...args, url },
          requireObservation: false,
          observation: window?.title ? { label: window.title } : null,
        })

        await focusBrowserWindow(env, session.pid, current.timeoutMs)
        const focused = await focusNode(a11yEnv, session.pid, addressBar.path, current.timeoutMs)
        if (focused && focused.focused === false) {
          throw new Error('无法把焦点交给地址栏，导航失败。')
        }
        // 地址栏里先全选再输入，才能覆盖旧地址。
        await typeIntoFocus(env, url, { clear: true, submit: true }, current.timeoutMs)

        // 页面需要一点时间加载，读一次新的地址栏确认落地了。
        await new Promise(resolve => setTimeout(resolve, 1500))
        let title = ''
        let finalUrl = ''
        try {
          const fresh = await resolveBrowserSession(a11yEnv, {
            pid: session.pid,
            maxDepth: 12,
            timeoutMs: current.timeoutMs,
          })
          const summary = summarizePage(fresh.tree, { textLimit: 0 })
          title = summary.title
          finalUrl = summary.url
        } catch {
          // 读不到就按未确认处理
        }

        invalidateObservation()
        return {
          pid: session.pid,
          url,
          title,
          final_url: finalUrl,
          risks: guarded.risks.map(risk => risk.id),
        }
      },
    },

    {
      name: 'linux_desktop_status',
      description: 'Report the state of the Linux desktop session: display, screen size, pointer position, focused window and the installed helper binaries.',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            display: { type: 'string' },
            xauthority: { type: 'string' },
            screenWidth: { type: 'integer' },
            screenHeight: { type: 'integer' },
            pointerX: { type: 'integer' },
            pointerY: { type: 'integer' },
            activeWindow: { type: 'string' },
            requireApproval: { type: 'boolean' },
            approvalMode: { type: 'string' },
            ttlMs: { type: 'integer' },
            allowedWindows: { type: 'array', items: { type: 'string' } },
            observationAgeMs: {
              oneOf: [{ type: 'integer' }, { type: 'null' }],
            },
            observationFresh: { type: 'boolean' },
            configPath: { type: 'string' },
            binaries: {
              type: 'object',
              properties: {
                xdotool: { type: 'string' },
                wmctrl: { type: 'string' },
                scrot: { type: 'string' },
                ffmpeg: { type: 'string' },
              },
            },
          },
          required: [
            'display',
            'screenWidth',
            'screenHeight',
            'pointerX',
            'pointerY',
            'activeWindow',
            'requireApproval',
            'approvalMode',
            'ttlMs',
            'allowedWindows',
            'observationFresh',
            'configPath',
            'binaries',
          ],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: [
              `<display>${value.display || '未检测到'}</display>`,
              `<screen>${value.screenWidth}x${value.screenHeight}</screen>`,
              `<pointer>${value.pointerX},${value.pointerY}</pointer>`,
              `<active_window>${value.activeWindow || '无'}</active_window>`,
              `<require_approval>${value.requireApproval}</require_approval>`,
              `<approval_mode>${value.approvalMode}</approval_mode>`,
              `<observation_ttl_ms>${value.ttlMs}</observation_ttl_ms>`,
              `<allowed_windows>${value.allowedWindows.length > 0 ? value.allowedWindows.join(' | ') : '（未限制）'}</allowed_windows>`,
              `<observation>${value.observationFresh ? '新鲜' : '无有效观察（写操作会被拒绝）'}${
                value.observationAgeMs === null ? '' : `，${Math.round(value.observationAgeMs / 1000)} 秒前`
              }</observation>`,
              `<config_path>${value.configPath}</config_path>`,
              `<binaries>xdotool=${value.binaries.xdotool || '缺失'} wmctrl=${value.binaries.wmctrl || '缺失'} scrot=${value.binaries.scrot || '缺失'} ffmpeg=${value.binaries.ffmpeg || '缺失'}</binaries>`,
            ].join('\n'),
          },
        ],
      },
      async execute() {
        const current = settings()
        const env = buildEnv(current)
        const geometry = await displayGeometry(env, { timeoutMs: current.timeoutMs })
        let pointer = { x: 0, y: 0 }
        try {
          pointer = await pointerLocation(env, { timeoutMs: current.timeoutMs })
        } catch {
          // pointer position is optional
        }
        let activeTitle = ''
        try {
          const active = await activeWindow(env, { timeoutMs: current.timeoutMs })
          activeTitle = `${active.id} ${active.title}`.trim()
        } catch {
          // focused window is optional
        }
        const binaries = binaryStatus(env)
        const observation = getObservation()
        const age = observation ? Date.now() - observation.at : null
        return {
          display: current.display,
          xauthority: current.xauthority,
          screenWidth: geometry.width,
          screenHeight: geometry.height,
          pointerX: pointer.x,
          pointerY: pointer.y,
          activeWindow: activeTitle,
          requireApproval: current.requireApproval,
          approvalMode: current.approvalMode,
          ttlMs: current.ttlMs,
          allowedWindows: current.allowedWindows,
          observationAgeMs: age,
          observationFresh: observation ? !observation.stale && age <= current.ttlMs : false,
          configPath: current.configPath,
          binaries: {
            xdotool: binaries.xdotool ?? '',
            wmctrl: binaries.wmctrl ?? '',
            scrot: binaries.scrot ?? '',
            ffmpeg: binaries.ffmpeg ?? '',
          },
        }
      },
    },
    {
      name: 'linux_check_env',
      description: [
        'Check whether this machine can drive the Linux desktop: every runtime dependency of the plugin',
        '(helper binaries such as xdotool/scrot/ffmpeg/wmctrl/xrandr/xprop and system packages such as',
        'python3-gi/gir1.2-atspi-2.0/at-spi2-core/libatk-adaptor), the X11 session (XTEST for input',
        'injection, EWMH for window management), DISPLAY/XAUTHORITY, and the plugin configuration file.',
        'Returns every problem found together with a fix hint and the exact command that installs the',
        'missing packages. Read-only: it changes nothing.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {},
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            checkedAt: { type: 'string' },
            settings: {
              type: 'object',
              properties: {
                display: { type: 'string' },
                xauthority: { type: 'string' },
                approvalMode: { type: 'string' },
                requireApproval: { type: 'boolean' },
                ttlMs: { type: 'integer' },
                allowedWindows: { type: 'array', items: { type: 'string' } },
                timeoutMs: { type: 'integer' },
                configPath: { type: 'string' },
              },
            },
            binaries: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  required: { type: 'boolean' },
                  purpose: { type: 'string' },
                  present: { type: 'boolean' },
                  path: { type: 'string' },
                  version: { type: 'string' },
                },
              },
            },
            dependencies: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  kind: { type: 'string', enum: ['binary', 'package'] },
                  need: { type: 'string', enum: ['required', 'recommended', 'optional'] },
                  purpose: { type: 'string' },
                  present: { type: 'boolean' },
                  path: { type: 'string' },
                  version: { type: 'string' },
                  detail: { type: 'string' },
                  packages: { type: 'array', items: { type: 'string' } },
                },
              },
            },
            install: {
              type: 'object',
              properties: {
                needed: { type: 'boolean' },
                packages: { type: 'array', items: { type: 'string' } },
                dependencies: { type: 'array', items: { type: 'string' } },
                command: { type: 'string' },
              },
            },
            x11: {
              type: 'object',
              properties: {
                display: { type: 'string' },
                socketPath: { type: 'string' },
                socketExists: { type: 'boolean' },
                xauthority: { type: 'string' },
                xauthorityExists: { type: 'boolean' },
                xtest: { type: 'boolean' },
                ewmh: { type: 'boolean' },
                geometry: { type: 'string' },
              },
            },
            config: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                exists: { type: 'boolean' },
                writable: { type: 'boolean' },
                values: { type: 'object' },
              },
            },
            a11y: {
              type: 'object',
              properties: {
                available: { type: 'boolean' },
                python3: { type: 'boolean' },
                gi: { type: 'boolean' },
                bus: { type: 'boolean' },
                busPath: { type: 'string' },
                detail: { type: 'string' },
              },
            },
            browser: {
              type: 'object',
              properties: {
                binary: { type: 'string' },
                binaryPath: { type: 'string' },
                available: { type: 'boolean' },
                instanceCount: { type: 'integer' },
                accessibleInstances: { type: 'integer' },
                busError: { type: 'string' },
                detail: { type: 'string' },
                instances: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      name: { type: 'string' },
                      pid: { type: 'integer' },
                      accessible: { type: 'boolean' },
                    },
                  },
                },
              },
            },
            summary: {
              type: 'object',
              properties: {
                errors: { type: 'integer' },
                warnings: { type: 'integer' },
                binariesPresent: { type: 'integer' },
                binariesTotal: { type: 'integer' },
                dependenciesPresent: { type: 'integer' },
                dependenciesTotal: { type: 'integer' },
                dependenciesMissing: { type: 'integer' },
              },
            },
            issues: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  level: { type: 'string' },
                  code: { type: 'string' },
                  message: { type: 'string' },
                },
              },
            },
          },
          required: ['ok', 'checkedAt', 'settings', 'binaries', 'dependencies', 'x11', 'config', 'summary', 'issues'],
        },
        render: (_args, value) => {
          const lines = [
            `<result>${value.ok ? '依赖齐备' : '存在问题，请按 issues 修复'}</result>`,
            ...(value.session === 'kde-wayland' && value.wayland
              ? [
                  '<session>KDE Plasma Wayland（截图 spectacle / 窗口 KWin 脚本 / 输入 ydotool）</session>',
                  `<kwin_scripting>${value.wayland.kwinScripting ? `可用（缩放 ${value.wayland.scale}）` : '不可用'}</kwin_scripting>`,
                  `<ydotoold>${value.wayland.ydotoold ? '运行中' : '未运行'}</ydotoold>`,
                  `<uinput>${value.wayland.uinput ? '可写' : '无权限'}</uinput>`,
                  `<clipboard>${value.wayland.clipboard ? 'Klipper 可用' : '不可用'}</clipboard>`,
                ]
              : [
                  `<display>${value.x11?.display || '未检测到'}</display>`,
                  `<xtest>${value.x11?.xtest ? '可用' : '不可用'}</xtest>`,
                  `<ewmh>${value.x11?.ewmh ? '可用' : '不可用'}</ewmh>`,
                ]),
            `<config_path>${value.config?.path || '未设置'}</config_path>`,
            '<dependencies>',
            ...(value.dependencies ?? []).map(entry =>
              `- ${entry.label || entry.id} [${entry.kind === 'package' ? '系统包' : '程序'}/${entry.need}]：${entry.present ? (entry.version || '已安装') : '缺失'}${entry.detail ? ` — ${entry.detail}` : ''} — ${entry.purpose}`,
            ),
            '</dependencies>',
          ]
          if (value.browser) {
            lines.push('<browser>')
            lines.push(`- 浏览器：${value.browser.binary || '未安装'}${value.browser.binaryPath ? ` (${value.browser.binaryPath})` : ''}`)
            lines.push(`- 无障碍总线上的实例：${value.browser.instanceCount ?? 0} 个，其中可读网页的：${value.browser.accessibleInstances ?? 0} 个`)
            for (const item of value.browser.instances ?? []) {
              lines.push(`  - ${item.name} (pid ${item.pid}) ${item.accessible ? '可读网页' : '缺少 --force-renderer-accessibility'}`)
            }
            if (value.browser.busError) lines.push(`- 总线错误：${value.browser.busError}`)
            if (value.browser.detail) lines.push(`- 说明：${value.browser.detail}`)
            lines.push('</browser>')
          }
          if (value.install?.needed) {
            lines.push('<install>')
            lines.push(`- 缺失依赖：${(value.install.dependencies ?? []).join(', ')}`)
            lines.push(`- 待安装软件包：${(value.install.packages ?? []).join(', ')}`)
            lines.push(`- 等价命令：${value.install.command || ''}`)
            lines.push('</install>')
          }
          if ((value.issues ?? []).length > 0) {
            lines.push('<issues>')
            for (const issue of value.issues ?? []) {
              lines.push(`- [${issue.level}] ${issue.message}`)
            }
            lines.push('</issues>')
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute() {
        return checkEnvironment({ config })
      },
    },
  ]
}

const POINTER_TOOLS = new Set(['linux_click', 'linux_drag', 'linux_scroll'])
const KEYBOARD_TOOLS = new Set(['linux_type', 'linux_key'])
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Cross-cutting behaviour for every state-changing tool:
 *   - yieldToUser: refuse keyboard input when the user switched focus since the
 *     last screenshot (the text would land in the user's window);
 *   - restorePointer: put the pointer back where the user left it after a
 *     click / drag / scroll;
 *   - autoScreenshot: after the action, capture a fresh (downscaled) screenshot,
 *     return it with the result and record it as the new observation, so the
 *     model can chain the next action without a separate linux_screenshot call.
 * The observation gate is unchanged: the new observation is taken *after* the
 * action, so "looked at screen A, acted on screen B" still cannot happen.
 */
function wrapWriteTools(ctx, settings, tools) {
  const screenshot = tools.find(tool => tool.name === 'linux_screenshot')
  return tools.map((tool) => {
    if (!WRITE_TOOLS.has(tool.name)) return tool
    const execute = tool.execute
    const render = tool.output?.render
    const wrapped = {
      ...tool,
      async execute(args, execCtx) {
        const current = settings()
        const env = buildEnv(current)

        if (current.yieldToUser && KEYBOARD_TOOLS.has(tool.name)) {
          const expected = getObservation()?.activeWindowId
          if (expected) {
            const now = await activeWindow(env, { timeoutMs: current.timeoutMs }).catch(() => null)
            if (now && now.id && now.id !== expected) {
              invalidateObservation()
              throw new Error(
                `焦点窗口已变化（截图时是 ${expected}，现在是 ${now.id} "${now.title}"，可能是用户切换了窗口）：`
                + '为免把输入打进用户的窗口，已取消。请重新 linux_screenshot，必要时先 linux_activate_window。',
              )
            }
          }
        }

        let home = null
        if (current.restorePointer && POINTER_TOOLS.has(tool.name)) {
          home = await pointerLocation(env, { timeoutMs: current.timeoutMs }).catch(() => null)
        }

        const value = await execute.call(tool, args, execCtx)
        if (home) {
          // 只在光标仍停在本次动作留下的位置时才放回去；用户期间动过鼠标就不再碰它。
          const leftAt = Number.isFinite(value?.to_x) ? { x: value.to_x, y: value.to_y }
            : Number.isFinite(value?.x) ? { x: value.x, y: value.y } : null
          const now = await pointerLocation(env, { timeoutMs: current.timeoutMs }).catch(() => null)
          const untouched = now && (leftAt
            ? Math.abs(now.x - leftAt.x) <= 12 && Math.abs(now.y - leftAt.y) <= 12
            : true)
          const away = now && (Math.abs(now.x - home.x) > 3 || Math.abs(now.y - home.y) > 3)
          if (untouched && away) {
            await sleep(60)
            await moveMouse(env, home.x, home.y, { timeoutMs: current.timeoutMs }).catch(() => {})
          }
        }

        if (!current.autoScreenshot || !screenshot || !ctx.get?.('attachments')) return value
        try {
          await sleep(350) // let the UI react before capturing
          const after = await screenshot.execute({ target: 'screen' })
          return { ...value, after_screenshot: after }
        } catch (error) {
          return { ...value, after_screenshot_error: String(error?.message ?? error) }
        }
      },
    }
    if (tool.output) {
      wrapped.output = {
        ...tool.output,
        schema: tool.output.schema && {
          ...tool.output.schema,
          properties: {
            ...tool.output.schema.properties,
            after_screenshot: { type: 'object' },
            after_screenshot_error: { type: 'string' },
          },
        },
        render: (renderArgs, value) => {
          const blocks = render ? render(renderArgs, value) : []
          if (value?.after_screenshot && screenshot?.output?.render) {
            const shot = screenshot.output.render({}, value.after_screenshot)
            blocks.push({ type: 'text', text: '<after_action_screenshot>动作完成后的新截图（已作为新的观察，可直接据此执行下一步）</after_action_screenshot>' }, ...shot)
          } else if (value?.after_screenshot_error) {
            blocks.push({ type: 'text', text: `（动作后自动截图失败：${value.after_screenshot_error}；下一步前请手动 linux_screenshot）` })
          }
          return blocks
        },
      }
    }
    return wrapped
  })
}
