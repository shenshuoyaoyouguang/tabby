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
        const shouldCopy = hasSelection && !this.suppressNextSelectionChange
        this.suppressNextSelectionChange = false
        return shouldCopy
    }
}
