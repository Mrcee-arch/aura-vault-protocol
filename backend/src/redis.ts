import Redis, { Cluster } from "ioredis";

let client: Redis | Cluster | null = null;
let _redisHealthy = false;

function createClient(): Redis | Cluster {
  const clusterNodes = process.env.REDIS_CLUSTER;

  if (clusterNodes) {
    const nodes = clusterNodes.split(",").map((node) => {
      const [host, port] = node.trim().split(":");
      return { host, port: parseInt(port || "6379", 10) };
    });
    return new Cluster(nodes, {
      redisOptions: {
        password: process.env.REDIS_PASSWORD,
        tls: process.env.REDIS_TLS === "true" ? {} : undefined,
      },
      enableReadyCheck: true,
      scaleReads: "slave",
    });
  }

  return new Redis(process.env.REDIS_URL || "redis://localhost:6379", {
    password: process.env.REDIS_PASSWORD,
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
    retryStrategy: (times) => Math.min(times * 100, 3000),
  });
}

export function getRedis(): Redis | Cluster {
  if (!client) {
    client = createClient();
    client.on("error", (err) => {
      console.error("[Redis] Error:", err.message);
      _redisHealthy = false;
    });
    client.on("connect", () => {
      console.log("[Redis] Connected");
      _redisHealthy = true;
    });
    client.on("ready", () => {
      console.log("[Redis] Ready");
      _redisHealthy = true;
    });
    client.on("reconnecting", () => {
      console.log("[Redis] Reconnecting...");
      _redisHealthy = false;
    });
    client.on("close", () => {
      _redisHealthy = false;
    });
  }
  return client;
}

/** Returns the last-known Redis health state without making a live call. */
export function isRedisHealthy(): boolean {
  return _redisHealthy;
}

/** Override the cached health state — used by circuit breaker and tests. */
export function setRedisHealthy(healthy: boolean): void {
  _redisHealthy = healthy;
}

export async function pingRedis(): Promise<boolean> {
  try {
    const result = await getRedis().ping();
    const ok = result === "PONG";
    _redisHealthy = ok;
    return ok;
  } catch {
    _redisHealthy = false;
    return false;
  }
}

export async function disconnectRedis(): Promise<void> {
  if (client) {
    await client.quit();
    client = null;
    _redisHealthy = false;
  }
}
