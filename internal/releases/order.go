package releases

import (
	"cmp"
	"slices"
	"time"

	"github.com/google/uuid"
)

// How a project orders its releases (projects.release_ordering). The order
// decides a release's previous and next release: what release health
// compares against, and which release "next release" means.
const (
	// OrderingTime orders releases by first seen (the default).
	OrderingTime = "time"
	// OrderingSemver orders releases by semantic version. A version that
	// does not parse keeps its place in time order.
	OrderingSemver = "semver"
)

// Entry is a release as ordering sees it.
type Entry struct {
	ID        uuid.UUID
	Version   string
	FirstSeen time.Time
	// Semver is the parsed version, when Parsed.
	Semver Semver
	Parsed bool
}

// NewEntry builds an Entry, parsing version.
func NewEntry(id uuid.UUID, version string, firstSeen time.Time) Entry {
	s, ok := ParseSemver(version)
	return Entry{ID: id, Version: version, FirstSeen: firstSeen, Semver: s, Parsed: ok}
}

func byTime(a, b Entry) int {
	if c := a.FirstSeen.Compare(b.FirstSeen); c != 0 {
		return c
	}
	if c := cmp.Compare(a.Version, b.Version); c != 0 {
		return c
	}
	return slices.Compare(a.ID[:], b.ID[:])
}

// Sort orders es oldest first under ordering (OrderingTime or
// OrderingSemver; anything else is time).
//
// Under semver, mixing parsed and unparsed versions must still give one
// consistent order, so it is built in two steps: every release takes its
// place in time order, then the parsed ones are reordered among their own
// places by version (equal precedence, such as 1.0.0+a and 1.0.0+b, by
// time). A version that does not parse therefore stays where time put it,
// and the parsed versions around it are in version order.
func Sort(es []Entry, ordering string) {
	slices.SortFunc(es, byTime)
	if ordering != OrderingSemver {
		return
	}
	var slots []int
	var parsed []Entry
	for i, e := range es {
		if e.Parsed {
			slots = append(slots, i)
			parsed = append(parsed, e)
		}
	}
	slices.SortStableFunc(parsed, func(a, b Entry) int {
		if c := a.Semver.Compare(b.Semver); c != 0 {
			return c
		}
		return byTime(a, b)
	})
	for i, slot := range slots {
		es[slot] = parsed[i]
	}
}

// Previous returns the release right before id in the ordering of es (which
// it sorts), and false when id is the first or not in es.
func Previous(es []Entry, id uuid.UUID, ordering string) (Entry, bool) {
	Sort(es, ordering)
	i := slices.IndexFunc(es, func(e Entry) bool { return e.ID == id })
	if i <= 0 {
		return Entry{}, false
	}
	return es[i-1], true
}

// Latest returns the last release of es in the ordering (which it sorts);
// false when es is empty.
func Latest(es []Entry, ordering string) (Entry, bool) {
	if len(es) == 0 {
		return Entry{}, false
	}
	Sort(es, ordering)
	return es[len(es)-1], true
}
