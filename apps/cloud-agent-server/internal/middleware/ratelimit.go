package middleware

import (
	"math"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

type tokenBucket struct {
	tokens   float64
	lastTick time.Time
}

// RateLimiter enforces per-tenant (or per-IP) token-bucket rate limiting.
type RateLimiter struct {
	rps   float64
	burst float64

	mu      sync.Mutex
	buckets map[string]*tokenBucket
	lastGC  time.Time
}

func NewRateLimiter(rps float64, burst int) *RateLimiter {
	if burst <= 0 && rps > 0 {
		burst = int(math.Ceil(rps))
	}
	return &RateLimiter{
		rps:     rps,
		burst:   float64(burst),
		buckets: make(map[string]*tokenBucket),
		lastGC:  time.Now(),
	}
}

func (rl *RateLimiter) Allow(key string, now time.Time) (allowed bool, retryAfterSeconds int) {
	if rl.rps <= 0 || rl.burst <= 0 {
		return true, 0
	}

	rl.mu.Lock()
	defer rl.mu.Unlock()

	if now.Sub(rl.lastGC) > 5*time.Minute {
		for k, b := range rl.buckets {
			if now.Sub(b.lastTick) > 10*time.Minute {
				delete(rl.buckets, k)
			}
		}
		rl.lastGC = now
	}

	b, ok := rl.buckets[key]
	if !ok {
		b = &tokenBucket{
			tokens:   rl.burst,
			lastTick: now,
		}
		rl.buckets[key] = b
	}

	elapsed := now.Sub(b.lastTick).Seconds()
	if elapsed > 0 {
		b.tokens = math.Min(rl.burst, b.tokens+elapsed*rl.rps)
		b.lastTick = now
	}

	if b.tokens >= 1.0 {
		b.tokens -= 1.0
		return true, 0
	}

	deficit := 1.0 - b.tokens
	wait := int(math.Ceil(deficit / rl.rps))
	if wait < 1 {
		wait = 1
	}
	return false, wait
}

// RateLimit applies token-bucket rate limiting keyed by authenticated UserID (falling back to client IP).
func RateLimit(rl *RateLimiter) gin.HandlerFunc {
	return func(c *gin.Context) {
		if rl == nil || rl.rps <= 0 {
			c.Next()
			return
		}
		key := "ip:" + c.ClientIP()
		if p, ok := GetPrincipal(c); ok && p.UserID != "" {
			key = "user:" + p.UserID
		}

		allowed, retryAfter := rl.Allow(key, time.Now())
		if !allowed {
			c.Header("Retry-After", strconv.Itoa(retryAfter))
			c.AbortWithStatusJSON(http.StatusTooManyRequests, gin.H{
				"error": gin.H{
					"code":    "RATE_LIMITED",
					"message": "rate limit exceeded; retry shortly",
				},
				"request_id": GetRequestID(c),
			})
			return
		}
		c.Next()
	}
}
