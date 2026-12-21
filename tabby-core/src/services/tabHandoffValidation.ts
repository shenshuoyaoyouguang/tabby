// 每个窗格对应一个会话，限制单次 IPC 需要处理的会话和布局节点数量。
export const maxHandoffSessions = 1024

export const maxHandoffPayloadBytes = 16 * 1024 * 1024

// Count raw UTF-8 string values without JSON-escaping terminal control characters.
export function isWithinHandoffPayloadLimit (value: unknown): boolean {
    const encoder = new TextEncoder()
    let stringBytes = 0

    try {
        const serialized = JSON.stringify(value, (_key, item) => {
            if (typeof item !== 'string') {
                return item
            }
            const length = encoder.encode(item).byteLength
            stringBytes += length
            if (stringBytes > maxHandoffPayloadBytes) {
                throw new Error('Handoff payload exceeds the size limit')
            }
            return 'x'.repeat(length)
        })
        return encoder.encode(serialized).byteLength <= maxHandoffPayloadBytes
    } catch {
        return false
    }
}

function isRecord (value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isValidHandoffSplit (split: unknown, count: number): boolean {
    const isIndex = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < count
    if (!isRecord(split) || count < 1 || count > maxHandoffSessions ||
        !Array.isArray(split.order) || split.order.length !== count ||
        !Array.from(split.order).every(isIndex) || new Set(split.order).size !== count ||
        (split.focused !== -1 && !isIndex(split.focused)) || (split.maximized !== -1 && !isIndex(split.maximized))) {
        return false
    }

    const pending = [split.layout]
    const used = new Set<number>()
    // 规范化后的分屏树至多有 count 个容器（含单窗格根节点），也据此拒绝环。
    let remaining = count
    while (pending.length) {
        const node = pending.pop()
        if (!isRecord(node) || (node.orientation !== 'h' && node.orientation !== 'v') ||
            !Array.isArray(node.children) || !node.children.length || node.children.length > count ||
            !Array.isArray(node.ratios) || node.ratios.length !== node.children.length) {
            return false
        }
        remaining--
        let total = 0
        for (const [i, child] of node.children.entries()) {
            const ratio = node.ratios[i]
            if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
                return false
            }
            total += ratio
            if (isIndex(child) && !used.has(child)) {
                used.add(child)
            } else if (child && typeof child === 'object' && pending.length < remaining) {
                pending.push(child)
            } else {
                return false
            }
        }
        if (Math.abs(total - 1) > 1e-6) {
            return false
        }
    }
    return used.size === count
}
