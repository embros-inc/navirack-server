package main

import (
	"log"
	"sync"
	"time"
)

// The page cache of a WordPress site (packs/php/images/prepend/page-cache.php) empties itself when WordPress changes
// something. What the panel changes from outside (files, restore, WP-CLI, search and replace) is told here.

const pageCacheForget = `d=/tmp/navirack-page-cache; [ ! -d "$d" ] || { date +%s.%6N > "$d/changed.agent" && mv "$d/changed.agent" "$d/changed"; }`

var (
	pagesMu   sync.Mutex
	pagesSoon = map[string]bool{}
	pagesWait = time.Second // a folder sent file by file counts once; overridden in tests
)

func (a *Agent) forgetPages(slug string) {
	if slug == "" || checkSlug(slug) != nil {
		return
	}
	pagesMu.Lock()
	defer pagesMu.Unlock()
	if pagesSoon[slug] {
		return
	}
	pagesSoon[slug] = true
	time.AfterFunc(pagesWait, func() {
		pagesMu.Lock()
		delete(pagesSoon, slug)
		pagesMu.Unlock()
		if cid, err := a.container(slug); err == nil { // a stopped site: its pages have expired or will within their lifetime
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"exec", cid, "sh", "-c", pageCacheForget}, Timeout: 20 * time.Second}); err != nil {
				log.Printf("page cache of %s not emptied: %v", slug, err)
			}
		}
	})
}
