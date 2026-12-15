import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SelectionCopyState } from '../src/frontends/selectionCopy.ts'

describe('selection copy state', () => {
    it('does not leave search suppression armed after an empty selection change', () => {
        const state = new SelectionCopyState()
        state.withSuppressedSelectionChanges(() => state.selectionChanged(false))

        assert.equal(state.selectionChanged(true), true)
    })

    it('suppresses the selection created by search only', () => {
        const state = new SelectionCopyState()
        let shouldCopy = true
        state.withSuppressedSelectionChanges(() => {
            shouldCopy = state.selectionChanged(true)
        })

        assert.equal(shouldCopy, false)
        assert.equal(state.selectionChanged(true), true)
    })

    it('does not leave suppression armed if search emits no selection change', () => {
        const state = new SelectionCopyState()
        let searchCompleted = false
        state.withSuppressedSelectionChanges(() => { searchCompleted = true })

        assert.equal(searchCompleted, true)
        assert.equal(state.selectionChanged(true), true)
    })

    it('restores copying if the search operation throws', () => {
        const state = new SelectionCopyState()
        assert.throws(() => state.withSuppressedSelectionChanges(() => { throw new Error('search failed') }), /search failed/)

        assert.equal(state.selectionChanged(true), true)
    })
})
