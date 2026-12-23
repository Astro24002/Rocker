// Only the optional diagnostic runner starts this loopback server in a separate process.
import { createSshTestServer } from "../electron/ssh/test-fixtures/ssh-server.ts"

if (!process.send) throw new Error("Expected soak parent IPC")
const ready = createSshTestServer()
let closing
const close = () => closing ??= ready.then(server => server.close())
process.once("disconnect", close)
process.on("message", async command => {
  const server = await ready
  if (command === "reset") {
    server.ptyRequests.length = 0
    server.ptyResizes.length = 0
  } else if (command === "drop") {
    server.dropTransports()
  } else if (command === "close") {
    await close()
  } else if (command !== "snapshot") {
    throw new Error("Unknown fixture operation")
  }
  if (process.connected) process.send({
    port: server.port, resources: server.resourceSnapshot(),
    ptyRequests: server.ptyRequests.length, ptyResizes: server.ptyResizes.length,
    pid: process.pid, memory: process.memoryUsage()
  })
})
