// 双向消息只在 Electron 主进程与其创建的任务进程之间流动。调用号只在当前连接内有效。
type Methods = Record<string, (...args: any[]) => unknown>;
type Packet =
  | { kind: 'call'; id: number; method: string; args: unknown[] }
  | { kind: 'reply'; id: number; result?: unknown; error?: string };

export function createChannel<Peer extends Methods>(send: (packet: Packet) => void, methods: Methods) {
  let seq = 0;
  let closed = false;
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  async function receive(packet: Packet) {
    if (closed) return;
    if (packet.kind === 'reply') {
      const job = waiting.get(packet.id);
      waiting.delete(packet.id);
      if (packet.error !== undefined) job?.reject(new Error(packet.error));
      else job?.resolve(packet.result);
      return;
    }
    const { id, method, args } = packet;
    try {
      if (!Object.hasOwn(methods, method)) throw Error('未知任务请求');
      const result = await methods[method](...args);
      if (id && !closed) send({ kind: 'reply', id, result });
    } catch (error) {
      if (id && !closed) send({ kind: 'reply', id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return {
    receive,
    call<K extends keyof Peer & string>(method: K, ...args: Parameters<Peer[K]>) {
      return new Promise<Awaited<ReturnType<Peer[K]>>>((resolve, reject) => {
        if (closed) return reject(Error('任务服务已关闭'));
        const id = ++seq;
        waiting.set(id, { resolve, reject });
        try { send({ kind: 'call', id, method, args }); }
        catch (error) { waiting.delete(id); reject(error); }
      });
    },
    notify<K extends keyof Peer & string>(method: K, ...args: Parameters<Peer[K]>) {
      if (!closed) send({ kind: 'call', id: 0, method, args });
    },
    close(error: Error) {
      closed = true;
      for (const job of waiting.values()) job.reject(error);
      waiting.clear();
    },
  };
}
