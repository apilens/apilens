package suspects

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// MaxCompareCommits is how many commits of a range the job checks: GitHub's
// compare lists at most the latest 250.
const MaxCompareCommits = 250

// MaxCompareFiles is how many changed files GitHub's compare lists. A
// comparison that lists that many may have changed more.
const MaxCompareFiles = 300

// HostCommit is a commit a host lists.
type HostCommit struct {
	SHA     string
	Message string
	Author  string
	Time    time.Time
}

// Comparison is a host's answer to comparing a base commit with a head.
type Comparison struct {
	// Commits are the range's commits, oldest first. A host that caps the
	// list returns the latest ones.
	Commits []HostCommit
	// Total is the number of commits in the range, as the host counts them.
	Total int
	// Files are the paths the whole range changed (aggregate: the host does
	// not say which commit changed which).
	Files []string
	// FilesTruncated is true when the host may have listed fewer files than
	// the range changed.
	FilesTruncated bool
	// DiffsIncomplete is true when the host cut the range's diffs short (a
	// GitLab comparison that timed out, or a too large diff), so the search
	// is partial even though every commit was listed.
	DiffsIncomplete bool
}

// BlameRange is a run of lines of a file last changed by one commit.
type BlameRange struct {
	Start, End int
	SHA        string
}

// Host is the part of a repository host the job needs, and the only part
// that differs between GitHub and GitLab. Repositories are named as the host
// does ("owner/name"); paths are repository paths, refs are commit SHAs.
// Methods return repoconn.ErrRateLimited, repoconn.ErrBroken or an error;
// the job keeps its previous answer on any error and retries later.
type Host interface {
	// Compare lists the commits after base up to head and the files they
	// changed together.
	Compare(ctx context.Context, repo, base, head string) (Comparison, error)
	// CommitFiles lists the paths one commit changed.
	CommitFiles(ctx context.Context, repo, sha string) ([]string, error)
	// Blame says which commit last changed each line of path at ref. A path
	// missing at ref has no ranges.
	Blame(ctx context.Context, repo, ref, path string) ([]BlameRange, error)
	// HasFile reports whether path exists at ref.
	HasFile(ctx context.Context, repo, ref, path string) (bool, error)
}

// Hosts finds the Host of an organization's Repository connection. It
// returns repoconn.ErrNotConnected when there is none and repoconn.ErrBroken
// when the host no longer honours it.
type Hosts interface {
	For(ctx context.Context, org uuid.UUID) (Host, error)
}
