import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SelectionCopyState } from '../src/frontends/selectionCopy.ts'

describe('selection copy state', () => {
    it('suppresses the search selection after clearing the previous selection', () => {
        const state = new SelectionCopyState()
        let shouldCopy = true
        state.withSuppressedSelectionChanges(() => {
            assert.equal(state.selectionChanged(false), false)
            shouldCopy = state.selectionChanged(true)
        })

        assert.equal(shouldCopy, false)
        assert.equal(state.selectionChanged(true), true)
    })

    it('does not leave suppression armed if search emits no event', () => {
        const state = new SelectionCopyState()
        state.withSuppressedSelectionChanges(() => undefined)

        assert.equal(state.selectionChanged(true), true)
    })

    it('restores copying if the search operation throws', () => {
        const state = new SelectionCopyState()
        assert.throws(() => state.withSuppressedSelectionChanges(() => { throw new Error('search failed') }), /search failed/)

        assert.equal(state.selectionChanged(true), true)
    })
})
