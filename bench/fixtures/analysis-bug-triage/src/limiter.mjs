export function createTokenBucket({ capacity, refillPerSecond, now = () => Date.now() }) {
  let tokens = capacity;
  let lastRefillAt = now();

  function refill(currentTime = now()) {
    const elapsedSeconds = (currentTime - lastRefillAt) / 1000;
    if (elapsedSeconds <= 0) return tokens;
    tokens = Math.max(capacity, tokens - elapsedSeconds * refillPerSecond);
    lastRefillAt = currentTime;
    return tokens;
  }

  function take(count = 1) {
    refill();
    if (tokens < count) return false;
    tokens -= count;
    return true;
  }

  return { refill, take, getTokens: () => tokens };
}
