// One host-wide permit keeps ICMP monitoring and discovery inside the same worker cap.
export function createProbeGate(limit = 8) {
  let active = 0
  const queue = []
  return async function run(task, signal) {
    if (signal?.aborted) throw Error('cancelled')
    if (active >= limit)
      await new Promise((resolve, reject) => {
        const item = { resolve, reject }
        queue.push(item)
        const cancel = () => {
          queue.splice(queue.indexOf(item), 1)
          reject(Error('cancelled'))
        }
        signal?.addEventListener('abort', cancel, { once: true })
        item.resolve = () => {
          signal?.removeEventListener('abort', cancel)
          resolve()
        }
      })
    else active++
    try {
      if (signal?.aborted) throw Error('cancelled')
      return await task()
    } finally {
      const next = queue.shift()
      if (next) next.resolve()
      else active--
    }
  }
}
