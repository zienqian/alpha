package eventbus

import (
	"sync"

	"cloud-agent-server/internal/model"
)

const subscriberBuffer = 128

// Bus provides in-process pub/sub delivery of persisted RunEvents to live SSE subscribers.
// Because every event is also persisted in run_events, clients can safely catch up via Last-Event-ID.
type Bus struct {
	mu   sync.RWMutex
	subs map[string]map[chan model.RunEvent]struct{}
}

func New() *Bus {
	return &Bus{
		subs: make(map[string]map[chan model.RunEvent]struct{}),
	}
}

// Subscribe attaches a listener channel for runID and returns a cleanup function.
func (b *Bus) Subscribe(runID string) (<-chan model.RunEvent, func()) {
	ch := make(chan model.RunEvent, subscriberBuffer)

	b.mu.Lock()
	if b.subs[runID] == nil {
		b.subs[runID] = make(map[chan model.RunEvent]struct{})
	}
	b.subs[runID][ch] = struct{}{}
	b.mu.Unlock()

	var once sync.Once
	unsub := func() {
		once.Do(func() {
			b.mu.Lock()
			if set, ok := b.subs[runID]; ok {
				if _, exists := set[ch]; exists {
					delete(set, ch)
					close(ch)
				}
				if len(set) == 0 {
					delete(b.subs, runID)
				}
			}
			b.mu.Unlock()
		})
	}
	return ch, unsub
}

// Publish fans out a persisted RunEvent to all active subscribers for its RunID.
func (b *Bus) Publish(evt model.RunEvent) {
	b.mu.RLock()
	set := b.subs[evt.RunID]
	for ch := range set {
		select {
		case ch <- evt:
		default:
			// Slow subscriber; client can reconnect with Last-Event-ID to recover.
		}
	}
	b.mu.RUnlock()
}

// CloseRun closes all active subscriber channels for a finished run.
func (b *Bus) CloseRun(runID string) {
	b.mu.Lock()
	set := b.subs[runID]
	delete(b.subs, runID)
	for ch := range set {
		close(ch)
	}
	b.mu.Unlock()
}
