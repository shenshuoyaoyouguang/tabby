export class SelectionCopyState {
    private suppressNextSelectionChange = false

    withSuppressedSelectionChanges<T> (action: () => T): T {
        this.suppressNextSelectionChange = true
        try {
            return action()
        } finally {
            this.suppressNextSelectionChange = false
        }
    }

    selectionChanged (hasSelection: boolean): boolean {
        if (!hasSelection) {
            return false
        }
        const shouldCopy = !this.suppressNextSelectionChange
        this.suppressNextSelectionChange = false
        return shouldCopy
    }
}
