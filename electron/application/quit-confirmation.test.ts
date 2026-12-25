import { describe, expect, it } from "vitest"
import { quitConfirmation } from "./quit-confirmation"

describe("quit confirmation", () => {
  it("summarizes duplicate terminals, live forwarding and outstanding transfers without listing idle tasks", () => {
    const pf = { hostId: "g", localAddress: "127.0.0.1", remoteAddress: "localhost", localPort: 4000, remotePort: 3000 }
    const options = quitConfirmation(true, {
      hosts: [{ id: "g", name: "G11" }],
      terminals: [{ hostId: "g", state: "connected" }, { hostId: "g", state: "connected" }],
      forwards: [{ ...pf, id: "one", status: "forwarding" }, { ...pf, id: "two", status: "stopped", localPort: 4200 }],
      transfers: [{ hostId: "g", direction: "download", status: "running" }, { hostId: "g", direction: "upload", status: "queued" }]
    })
    expect(options).toMatchObject({ buttons: ["取消", "退出"], defaultId: 0, cancelId: 0 })
    expect(options.detail).toContain("SSH (2)\nG11 × 2")
    expect(options.detail).toContain("端口转发 (1)\nG11 · 4000 → 3000")
    expect(options.detail).not.toContain("4200")
    expect(options.detail).toContain("SFTP (2)\nG11 · 下载\nG11 · 上传 · 排队中")
  })
})
