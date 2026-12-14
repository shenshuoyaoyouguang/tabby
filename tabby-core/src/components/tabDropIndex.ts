/** Use the same insertion point for the incoming preview and the eventual drop. */
export function tabDropIndex (x: number, y: number): number|null {
    const bar = document.querySelector('.tab-bar')
    const bounds = bar?.getBoundingClientRect()
    if (!bar || !bounds || !(x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom)) {
        return null
    }
    const vertical = !!bar.closest('.tabs-on-left, .tabs-on-right')
    const headers = bar.querySelectorAll('.tabs > tab-header')
    for (let i = 0; i < headers.length; i++) {
        const rect = headers[i].getBoundingClientRect()
        if (vertical ? y < (rect.top + rect.bottom) / 2 : x < (rect.left + rect.right) / 2) {
            return i
        }
    }
    return headers.length
}
