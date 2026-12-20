export const BOOTSTRAP_DATA = 'BOOTSTRAP_DATA'

export interface RecoveryToken {
    [_: string]: any
    type: string
    tabIcon?: string|null
    tabColor?: string|null
    tabPinned?: boolean
    tabCustomTitleVisible?: boolean
}

export interface TabDragPoint {
    x: number
    y: number
}

export type DetachedTabLaunch = {
    handoffId: string
    recoveryToken: RecoveryToken
    terminalState: string
    viewOnly?: boolean
    position?: TabDragPoint
    sessions?: { id: string, terminalState: string }[]
} & (
    | { targetId: number, point: TabDragPoint }
    | { targetId?: undefined, point?: undefined }
)

export interface PluginInfo {
    name: string
    description: string
    packageName: string
    isBuiltin: boolean
    isLegacy: boolean
    version: string
    author: string
    homepage?: string
    path?: string
    info?: any
    searchScore?: number
}

export interface BootstrapData {
    config: Record<string, any>
    executable: string
    isMainWindow: boolean
    windowID: number
    detachedTab?: DetachedTabLaunch
    installedPlugins: PluginInfo[]
    userPluginsPath: string
}
