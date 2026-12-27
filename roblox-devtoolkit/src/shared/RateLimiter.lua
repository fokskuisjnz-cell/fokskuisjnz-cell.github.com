local RateLimiter = {}
RateLimiter.__index = RateLimiter

function RateLimiter.new(perSecond, burst)
	return setmetatable({ rate = perSecond, burst = burst, buckets = {} }, RateLimiter)
end

function RateLimiter:allow(key, now)
	local b = self.buckets[key]
	if not b then
		b = { tokens = self.burst, at = now }
		self.buckets[key] = b
	end
	b.tokens = math.min(self.burst, b.tokens + (now - b.at) * self.rate)
	b.at = now
	if b.tokens < 1 then
		return false
	end
	b.tokens -= 1
	return true
end

function RateLimiter:remove(key)
	self.buckets[key] = nil
end

return RateLimiter
