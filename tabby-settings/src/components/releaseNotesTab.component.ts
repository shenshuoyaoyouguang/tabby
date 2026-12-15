/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import { marked } from '../../node_modules/marked/lib/marked.esm.js'
import { Component, ElementRef, Injectable, Injector, SecurityContext } from '@angular/core'
import { DomSanitizer } from '@angular/platform-browser'
import { BaseTabComponent, RecoveryToken, TabRecoveryProvider, TranslateService } from 'tabby-core'

export interface Release {
    name: string
    version: string
    content: string
    date: Date
}

/** @hidden */
@Component({
    selector: 'release-notes-tab',
    templateUrl: './releaseNotesTab.component.pug',
    styleUrls: ['./releaseNotesTab.component.scss'],
})
export class ReleaseNotesComponent extends BaseTabComponent {
    releases: Release[] = []
    lastPage = 0
    scrollTop = 0
    private readonly loadingPages = new Set<number>()

    constructor (
        translate: TranslateService,
        injector: Injector,
        private domSanitizer: DomSanitizer,
        private host: ElementRef<HTMLElement>,
    ) {
        super(injector)
        this.setTitle(translate.instant(_('Release notes')))
    }

    ngOnInit () {
        if (!this.lastPage) {
            this.loadReleases(1)
        } else {
            for (const release of this.releases) {
                release.content = this.domSanitizer.sanitize(SecurityContext.HTML, release.content) ?? ''
            }
        }
    }

    ngAfterViewInit () {
        if (this.scrollTop) {
            requestAnimationFrame(() => {
                this.host.nativeElement.scrollTop = this.scrollTop
            })
        }
    }

    async getHandoffToken (): Promise<ReleaseNotesHandoffToken> {
        return {
            type: 'release-notes-handoff',
            releases: this.releases.map(r => ({ ...r, date: r.date.toISOString() })),
            lastPage: this.lastPage,
            scrollTop: this.host.nativeElement.scrollTop,
        }
    }

    async loadReleases (page) {
        if (this.loadingPages.has(page)) {
            return
        }
        this.loadingPages.add(page)
        try {
            console.log('Loading releases page', page)
            const response = await fetch(`https://api.github.com/repos/eugeny/tabby/releases?page=${page}`, {
                headers: { Accept: 'application/vnd.github.v3+json' },
            })
            const releases = await response.json()
            this.releases = this.releases.concat(releases.map(r => ({
                name: r.name,
                version: r.tag_name,
                content: this.domSanitizer.sanitize(SecurityContext.HTML, marked(r.body)) ?? '',
                date: new Date(r.created_at),
            })))
            this.lastPage = page
        } finally {
            this.loadingPages.delete(page)
        }
    }

    onScrolled () {
        this.loadReleases(this.lastPage + 1)
    }
}

interface ReleaseNotesHandoffToken extends RecoveryToken {
    type: 'release-notes-handoff'
    releases: (Omit<Release, 'date'> & { date: string })[]
    lastPage: number
    scrollTop: number
}

@Injectable()
export class ReleaseNotesTabRecoveryProvider extends TabRecoveryProvider<ReleaseNotesComponent> {
    async applicableTo (token: RecoveryToken) {
        return token.type === 'release-notes-handoff'
    }

    async recover ({ releases, lastPage, scrollTop }: ReleaseNotesHandoffToken) {
        return {
            type: ReleaseNotesComponent,
            inputs: {
                releases: releases.map(r => ({ ...r, date: new Date(r.date) })),
                lastPage,
                scrollTop,
            },
        }
    }
}
