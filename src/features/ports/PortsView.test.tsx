import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useMemo, useState } from "react"
import type { DiscoveredPort, ForwardingProfileRequest, ForwardingProfileView, HostProfile } from "../../app/types"
import { forwardingList, initialQuery } from "./forwarding-list"
import { useForwarding, usePortDiscovery } from "./use-forwarding"
import type { RockerBridge } from "../../../electron/ipc/bridge-contract"
import { I18nProvider } from "../../i18n"
import { LegacyPortsView } from "./LegacyPortsView"
import { PortsView } from "./PortsView"

const hosts: HostProfile[] = ["G11", "G12", "Web-01", "Empty"].map((name, i) => ({
  id: `host-${"abcd"[i]}`, name, host: `192.0.2.${11+i}`, username: "root", authMethod: "password", port: 22, favorite: false, notes: ""
}))
function sample(host: number, name: string, localPort: number, remotePort: number, state: "forwarding" | "error" | "stopped" | "suspended" = "forwarding"): ForwardingProfileView {
  const profile = { ...profileFixture(), id: name, hostId: hosts[host].id, name, localPort, remotePort }
  return { profile, runtime: { ...profile, id: `runtime-${name}`, profileId: name, status: state } }
}
const rows = [
  sample(0, "Admin console", 18080, 8080, "error"), sample(0, "Development API", 13000, 3000),
  sample(0, "PostgreSQL", 15432, 5432, "stopped"), sample(0, "Redis cache", 16379, 6379),
  sample(1, "Grafana", 23000, 3000), sample(1, "Prometheus", 19090, 9090),
  sample(2, "Documentation", 15173, 5173, "stopped"), sample(2, "Staging gateway", 18443, 8443)
]
const minio: DiscoveredPort = { id: "minio", process: "MinIO", source: "ss", remoteAddress: "0.0.0.0", remotePort: 9000, status: "discovered" }
function fixture(data = rows) {
  const ports = {
    listOverview: vi.fn(async () => data), list: vi.fn(async () => data.flatMap(row => row.runtime ?? [])),
    openWorkspace: vi.fn(async (_id: string, _hostId: string) => undefined), closeWorkspace: vi.fn(async () => undefined),
    scan: vi.fn(async () => [minio]), startProfile: vi.fn(), resume: vi.fn(), stop: vi.fn(), removeProfile: vi.fn(),
    createProfile: vi.fn(async () => profileFixture()), updateProfile: vi.fn(async (_id: string, _form: ForwardingProfileRequest) => profileFixture())
  }
  let emit = () => {}
  const bridge = { ports, events: { onForwardingEvent: (fn: () => void) => { emit = fn; return () => {} } } } as unknown as RockerBridge
  function TestWindow({ initial }: { initial?: HostProfile }) {
    const [host, setHost] = useState(initial)
    const target = useMemo(() => host && { hostId: host.id }, [host])
    const forwarding = useForwarding(bridge, true, host ? "detail" : "overview")
    const discovery = usePortDiscovery(bridge, target)
    return <I18nProvider><output data-testid="count">{forwarding.running}</output>
      <PortsView bridge={bridge} host={host} hosts={hosts} forwarding={forwarding} discovery={discovery} sshAvailable
        onHost={setHost} onBack={() => setHost(undefined)} bindAddress="127.0.0.1"/></I18nProvider>
  }
  return { ports, bridge, emit: () => emit(), mount: (initial?: HostProfile) => render(<TestWindow initial={initial}/> ) }
}
const button = (name: string) => screen.getByRole("button", { name })
const search = (value: string) => fireEvent.change(screen.getByRole("searchbox"), { target: { value } })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe("PF feature", () => {
  it("partitions all effective remote ports once and leaves discovery and overview independent", () => {
    const ports = [1, 4999, 5000, 9999, 10000, 19999, 20000, 29999, 30000, 39999, 40000, 65535]
    const data = ports.map((port, i) => sample(0, String(port), 10000 + i, port))
    data[0].profile.remotePort = 60000
    const list = (range?: number) => forwardingList(data, hosts, { ...initialQuery, range }, hosts[0])
    expect(list().groups[0].rules).toHaveLength(12)
    expect(list().ranges.map(item => item.active)).toEqual([12, 2, 2, 2, 2, 2, 2])
    for (let i = 0; i < ports.length; i += 2) {
      const result = list(ports[i])
      expect(result.groups[0].rules.map(row => row.runtime?.remotePort)).toEqual(ports.slice(i, i + 2))
    }
    expect(forwardingList(data, hosts, initialQuery).groups[0].rules).toHaveLength(3)
  })

  it("combines independent filters and updates live counts without reading profiles or counting other hosts", async () => {
    const { mount, ports, emit } = fixture()
    mount(hosts[0])
    await screen.findByText("Admin console")
    const band = () => screen.getByRole("button", { name: /^5000–9999/ })
    const stopped = () => screen.getByRole("button", { name: /^Stopped/ })
    expect(band()).toHaveTextContent("5000–9999 3")
    expect(band()).toHaveAttribute("title", "5000–9999 · 3 configured, 1 forwarding")
    fireEvent.click(band())
    expect(screen.getAllByRole("switch")).toHaveLength(3)
    fireEvent.click(stopped())
    expect(screen.getByRole("switch")).toHaveTextContent("Stopped")
    expect(band()).toHaveTextContent("5000–9999 3")
    fireEvent.click(band())
    expect(stopped()).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(stopped())
    expect(screen.getAllByRole("switch")).toHaveLength(4)
    search("Redis")
    expect(band()).toHaveAttribute("title", "5000–9999 · 3 configured, 1 forwarding")
    ports.list.mockResolvedValue([])
    await act(async () => emit())
    expect(band()).toHaveTextContent("5000–9999 3")
    expect(band()).toHaveAttribute("title", "5000–9999 · 3 configured, 0 forwarding")
    expect(ports.listOverview).toHaveBeenCalledOnce()
  })

  it("reveals a match outside both filters and keeps the query without scanning or changing rules", async () => {
    const { mount, ports } = fixture()
    mount(hosts[0])
    await screen.findByText("Redis cache")
    fireEvent.click(screen.getByRole("button", { name: /^1–4999/ }))
    fireEvent.click(screen.getByRole("button", { name: /^Stopped/ }))
    expect(screen.getByText("No matches.")).toBeVisible()
    search("6379")
    expect(screen.getByText("1 match outside the current filters")).toBeVisible()
    expect(screen.queryByText("No matches.")).toBeNull()
    fireEvent.click(button("5000–9999 Forwarding"))
    expect(screen.getByRole("searchbox")).toHaveValue("6379")
    expect(screen.getByRole("searchbox")).toHaveFocus()
    expect(screen.getByText("Redis cache")).toBeVisible()
    expect(screen.queryByText(/outside the current filters/)).toBeNull()
    expect(ports.scan).not.toHaveBeenCalled()
    expect(ports.startProfile).not.toHaveBeenCalled()
    expect(ports.stop).not.toHaveBeenCalled()
  })

  it("groups hidden hits by actual range and status, including separate bindings and suspended rules", async () => {
    const data = [sample(0, "Web A", 10001, 80), sample(0, "Web B", 10002, 8080, "stopped"),
      sample(0, "Web C", 10003, 8080, "stopped"), sample(0, "Web D", 10004, 8080, "suspended"),
      sample(1, "Web E", 10005, 80, "stopped")]
    fixture(data).mount(hosts[0])
    await screen.findByText("Web A")
    fireEvent.click(within(screen.getByRole("group", { name: "Status" })).getByRole("button", { name: /^Forwarding/ }))
    search("web")
    expect(screen.getByText("1 shown, 3 more outside the filters")).toBeVisible()
    expect(button("5000–9999 Stopped 2")).toBeVisible()
    fireEvent.click(button("5000–9999 Suspended 1"))
    expect(screen.getByText("Web D")).toBeVisible()
    expect(screen.getAllByRole("switch")).toHaveLength(3)
    fireEvent.click(button("1–4999 Forwarding"))
    fireEvent.click(button("Show all matches"))
    expect(screen.getAllByRole("switch")).toHaveLength(4)
    expect(screen.getByRole("searchbox")).toHaveValue("web")
    expect(screen.queryByText(/outside the filters/)).toBeNull()
  })

  it.each([true, false])("uses one text switch, blocks double activation, retries errors and resumes suspended instances (detail=%s)", async detail => {
    const { mount, ports } = fixture([sample(0, "DB", 8888, 80), sample(0, "Web", 8889, 81, "error"), sample(0, "App", 8890, 82, "suspended")])
    let finish!: () => void
    ports.stop.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    mount(detail ? hosts[0] : undefined)
    const live = await screen.findByRole("switch", { name: /DB/ })
    expect(live).toHaveTextContent("Forwarding")
    expect(live).toHaveAttribute("aria-checked", "true")
    expect(screen.queryByRole("button", { name: "Actions DB" })).toBeNull()
    fireEvent.click(live)
    expect(live).toBeDisabled()
    fireEvent.click(live)
    expect(ports.stop).toHaveBeenCalledExactlyOnceWith("runtime-DB")
    await act(async () => finish())
    fireEvent.click(screen.getByRole("switch", { name: /Web · Error · Retry forwarding/ }))
    fireEvent.click(screen.getByRole("switch", { name: /App/ }))
    await waitFor(() => expect(ports.resume).toHaveBeenCalledWith("runtime-App"))
    expect(ports.startProfile).toHaveBeenCalledWith("Web")
  })

  it("caps each legacy host independently, preferring live profiles without mutating the source", () => {
    const { groups, counts } = forwardingList(rows, hosts, initialQuery)
    expect(groups.map(g => g.total)).toEqual([4, 2, 2])
    expect(groups[0].rules.map(r => r.profile.remotePort)).toEqual([3000, 6379, 5432])
    expect(counts).toEqual({ all: 8, forwarding: 5, stopped: 2, error: 1 })
    expect(groups[1].rules.map(r => r.profile.remotePort)).toEqual([3000, 9090])
    expect(rows[0].profile.name).toBe("Admin console")
    expect(forwardingList(rows, hosts, { ...initialQuery, text: "192.0.2.11", status: "error" }).counts.all).toBe(4)
    expect(forwardingList(rows, hosts, { ...initialQuery, text: "3000" }).groups).toHaveLength(2)
    expect(forwardingList(rows, hosts, { ...initialQuery, text: "3000" }, hosts[0]).counts.all).toBe(1)
    expect(forwardingList(rows, hosts, { ...initialQuery, text: " gRaFaNa " }, hosts[0]).counts.all).toBe(0)
  })

  it("ranks successful activations, not edits, and searches beyond the three displayed rules", () => {
    const data = rows.slice(0, 4).map(({ profile, runtime }, i) => ({ runtime, profile: {
      ...profile, lastForwardedAt: `2026-12-0${[1, 3, 4, 2][i]}T00:00:00.000Z`,
      updatedAt: `2026-12-0${9-i}T00:00:00.000Z`
    } }))
    const list = (text = "", host?: HostProfile) => forwardingList(data, hosts, { ...initialQuery, text }, host).groups[0]
    expect(list().rules.map(row => row.profile.remotePort)).toEqual([5432, 3000, 6379])
    expect(list("8080").rules.map(row => row.profile.name)).toEqual(["Admin console"])
    expect(list("8080").total).toBe(4)
    expect(list("", hosts[0]).rules.map(row => row.profile.remotePort)).toEqual([3000, 5432, 6379, 8080])
  })

  it("updates live switches without re-reading recency until refresh or re-entry", async () => {
    const data = ["One", "Two", "Three", "Four"].map((name, i) => sample(0, name, 5000 + i, 3000 + i, "stopped"))
    const { mount, ports, emit } = fixture(data)
    ports.startProfile.mockImplementation((name: string) => {
      const index = data.findIndex(row => row.profile.id === name)
      const row = data[index]
      data[index] = { profile: { ...row.profile, lastForwardedAt: "2026-12-01" }, runtime: { ...row.runtime!, status: "forwarding" } }
    })
    mount()
    await screen.findByText("One")
    const names = () => screen.getAllByText(/^(One|Two|Three|Four)$/).map(node => node.textContent)
    fireEvent.click(screen.getAllByRole("switch")[2])
    await waitFor(() => expect(screen.getAllByRole("switch")[2]).toHaveAttribute("aria-checked", "true"))
    expect(names()).toEqual(["One", "Two", "Three"])
    ports.stop.mockImplementation(() => { data[2] = { profile: data[2].profile } })
    fireEvent.click(screen.getAllByRole("switch")[2])
    await waitFor(() => expect(screen.getAllByRole("switch")[2]).toHaveAttribute("aria-checked", "false"))
    expect(names()).toEqual(["One", "Two", "Three"])
    search("Four")
    fireEvent.click(screen.getByRole("switch"))
    await waitFor(() => expect(screen.getByTestId("count")).toHaveTextContent("1"))
    search("")
    await act(async () => { emit(); window.dispatchEvent(new Event("focus")) })
    expect(ports.listOverview).toHaveBeenCalledOnce()
    expect(names()).toEqual(["One", "Two", "Three"])
    fireEvent.click(button("Refresh overview"))
    await waitFor(() => expect(names()).toEqual(["Three", "Four", "One"]))
    fireEvent.click(button("Details G11"))
    await screen.findByText("Two")
    data[1].profile.lastForwardedAt = "2026-12-02"
    fireEvent.click(button("Forwarding overview"))
    await waitFor(() => expect(names()).toEqual(["Two", "Three", "Four"]))
  })

  it("preserves filtered cards, scroll and global running count across host switches", async () => {
    const { mount, ports } = fixture()
    mount()
    await screen.findByText("Development API")
    expect(screen.getByTestId("count")).toHaveTextContent("5")
    const card = within(screen.getByRole("region", { name: "G11" }))
    expect(card.getAllByRole("switch")).toHaveLength(3)
    expect(screen.queryByText("Admin console")).toBeNull()
    expect(screen.queryByText("Scan remote services")).toBeNull()
    expect(ports.openWorkspace).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: /^Error/ }))
    expect(card.getByText("Admin console")).toBeVisible()
    search("3000")
    fireEvent.click(screen.getByRole("button", { name: /^Forwarding/ }))
    document.querySelector(".patchbay")!.scrollTop = 72
    fireEvent.click(screen.getByRole("button", { name: /G11.*View all 4/ }))
    expect(screen.getAllByRole("switch")).toHaveLength(4)
    expect(await screen.findByRole("button", { name: "Scan remote services" })).toBeEnabled()
    expect(screen.getByRole("searchbox")).toHaveValue("")
    expect(ports.scan).not.toHaveBeenCalled()
    search("Grafana")
    expect(screen.getByText("No matching rules on this host")).toBeVisible()
    search("")
    fireEvent.click(screen.getByTitle("Switch host"))
    const current = screen.getByRole("menuitemradio", { name: "G11" })
    expect(current).toHaveFocus()
    fireEvent.keyDown(current, { key: "End" })
    const empty = screen.getByRole("menuitemradio", { name: "Empty" })
    expect(empty).toHaveFocus()
    fireEvent.click(empty)
    expect(screen.getByTitle("Switch host")).toHaveFocus()
    expect(screen.getByText("No forwarding rules for this Host")).toBeVisible()
    fireEvent.click(button("Forwarding overview"))
    expect(screen.getByRole("searchbox")).toHaveValue("3000")
    expect(screen.getByRole("button", { name: /^Forwarding/ })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByText("Grafana")).toBeVisible()
    expect(document.querySelector(".patchbay")!.scrollTop).toBe(72)
    search("")
    expect(screen.getAllByRole("switch")).toHaveLength(5)
    expect(screen.getByTestId("count")).toHaveTextContent("5")
    expect(ports.stop).not.toHaveBeenCalled()
  })

  it("requires an explicit global host and opens that host only after saving", async () => {
    const { mount, ports } = fixture([])
    mount()
    fireEvent.click(button("New forward"))
    fireEvent.change(screen.getByLabelText("Profile name"), { target: { value: "Web console" } })
    fireEvent.click(button("Save profile"))
    expect(ports.createProfile).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole("combobox", { name: "Host" }), { target: { value: hosts[0].id } })
    fireEvent.click(button("Save profile"))
    expect(await screen.findByTitle("Switch host")).toHaveTextContent("G11")
    expect(ports.createProfile).toHaveBeenCalledWith(hosts[0].id, expect.objectContaining({ name: "Web console" }))
    expect(ports.startProfile).not.toHaveBeenCalled()
  })

  it("restores keyboard focus and keeps slash out of a menu or modal", async () => {
    fixture().mount(hosts[0])
    await screen.findByText("Development API")
    fireEvent.keyDown(document, { key: "/" })
    expect(screen.getByRole("searchbox")).toHaveFocus()
    const trigger = screen.getByTitle("Switch host")
    fireEvent.click(trigger)
    const selected = screen.getByRole("menuitemradio", { name: "G11" })
    fireEvent.keyDown(selected, { key: "/" })
    expect(selected).toHaveFocus()
    fireEvent.keyDown(selected, { key: "Escape" })
    expect(trigger).toHaveFocus()
    const opener = button("New forward")
    opener.focus()
    fireEvent.click(opener)
    fireEvent.keyDown(document, { key: "/" })
    expect(screen.getByLabelText("Profile name")).toHaveFocus()
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }))
    expect(opener).toHaveFocus()
  })

  it("keeps one pending request across navigation and sends failures to the profile log", async () => {
    const { ports, mount } = fixture([sample(0, "Test", 10010, 10, "stopped")])
    let reject!: (error: Error) => void
    ports.startProfile.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    mount()
    fireEvent.click(await screen.findByRole("switch"))
    fireEvent.click(button("Details G11"))
    expect(screen.getByRole("switch")).toBeDisabled()
    await act(async () => reject(new Error("LOCAL_PORT_IN_USE")))
    expect(screen.queryByText(/already in use/)).toBeNull()
    fireEvent.click(button("10 Test"))
    expect(screen.getByRole("log")).toHaveTextContent("already in use")
    expect(ports.startProfile).toHaveBeenCalledOnce()
  })

  it("distinguishes scanning from refresh with a labelled radar before any scan", async () => {
    const { mount, ports } = fixture()
    mount(hosts[0])
    const scan = await screen.findByRole("button", { name: "Scan remote services" })
    expect(scan).toHaveTextContent("Scan remote services")
    expect(scan.querySelector("svg")).toHaveClass("lucide-radar")
    expect(ports.scan).not.toHaveBeenCalled()
  })

  it("shares switch styling without making an unconfigured service a live toggle", async () => {
    const { mount, ports } = fixture()
    ports.scan.mockResolvedValue([minio, { ...minio, id: "postgres", remotePort: 5432 }])
    mount(hosts[0])
    fireEvent.click(await screen.findByRole("button", { name: "Scan remote services" }))
    const picker = within(screen.getByRole("dialog"))
    const create = await picker.findByRole("button", { name: "Forward port 9000" })
    fireEvent.click(picker.getByRole("checkbox", { name: "Show all ports" }))
    expect(picker.getByRole("switch")).toHaveClass("text-switch")
    expect(create).toHaveClass("text-switch")
    expect(create).not.toHaveAttribute("aria-checked")
    expect(create.querySelector("i svg")).toHaveClass("lucide-plus")
    fireEvent.click(create)
    expect(screen.getByLabelText("Remote port")).toHaveValue(9000)
    expect(ports.createProfile).not.toHaveBeenCalled()
    expect(ports.startProfile).not.toHaveBeenCalled()
  })

  it("scopes discovered services by host and address independently of the main filters", async () => {
    const { mount, ports } = fixture()
    ports.scan.mockResolvedValue([9000, 8080, 5432, 3000, 9090].map(remotePort =>
      ({ ...minio, remotePort, id: String(remotePort) })).concat({ ...minio, remotePort: 3000, remoteAddress: "::1" }))
    mount(hosts[0])
    await screen.findByText("Development API")
    search("redis")
    const open = button("Scan remote services")
    open.focus()
    fireEvent.click(open)
    const dialog = screen.getByRole("dialog", { name: "Remote services / G11" })
    const picker = within(dialog)
    expect(picker.getByRole("searchbox")).toHaveValue("redis")
    await picker.findByText("No matching ports or services")
    fireEvent.click(picker.getByRole("button", { name: "Clear" }))
    await picker.findByText("9000")
    expect(picker.getByRole("searchbox")).toHaveFocus()
    expect(picker.getAllByRole("row").slice(1).map(row => row.querySelector("td")?.textContent)).toEqual(["3000", "9000", "9090"])
    expect(picker.queryByRole("switch")).toBeNull()
    fireEvent.click(picker.getByRole("checkbox", { name: "Show all ports" }))
    expect(picker.getAllByRole("switch")).toHaveLength(3)
    fireEvent.change(picker.getByRole("searchbox"), { target: { value: "8080" } })
    fireEvent.click(picker.getByRole("switch", { name: /Admin console.*Error/ }))
    await waitFor(() => expect(ports.startProfile).toHaveBeenCalledWith("Admin console"))
    fireEvent.click(picker.getByRole("button", { name: "Rescan" }))
    await picker.findByText("8080")
    expect(picker.getAllByRole("switch")).toHaveLength(1)
    fireEvent(dialog, new Event("cancel", { cancelable: true }))
    expect(open).toHaveFocus()
    expect(screen.getByRole("searchbox")).toHaveValue("redis")
    fireEvent.click(open)
    await screen.findByText("No matching ports or services")
    expect(within(screen.getByRole("dialog")).getByRole("searchbox")).toHaveValue("redis")
    expect(screen.getByRole("checkbox")).not.toBeChecked()
    expect(ports.closeWorkspace).not.toHaveBeenCalled()
  })

  it("copies only search text, reveals saved services, and clears locally without rescanning", async () => {
    const { mount, ports } = fixture()
    ports.scan.mockResolvedValue([{ ...minio, id: "cache", remotePort: 6379, process: "Redis" },
      { ...minio, id: "replica", remotePort: 6381, process: "Redis replica" }])
    mount(hosts[0])
    await screen.findByText("Redis cache")
    const range = screen.getByRole("button", { name: /^1–4999/ })
    const stopped = screen.getByRole("button", { name: /^Stopped/ })
    fireEvent.click(range)
    fireEvent.click(stopped)
    search("6379")
    fireEvent.click(button("Scan remote services"))
    const picker = within(screen.getByRole("dialog"))
    const box = picker.getByRole("searchbox")
    expect(box).toHaveValue("6379")
    const all = picker.getByRole("checkbox")
    expect(all).not.toBeChecked()
    expect(await picker.findByRole("button", { name: "1 configured port found Show" })).toBeVisible()
    expect(picker.queryByText("No matching ports or services")).toBeNull()
    fireEvent.change(box, { target: { value: "REDIS" } })
    expect(picker.getByText("Redis replica")).toBeVisible()
    fireEvent.click(picker.getByRole("button", { name: "1 configured port hidden Show" }))
    expect(all).toBeChecked()
    expect(picker.getByRole("switch")).toHaveAttribute("aria-checked", "true")
    fireEvent.click(button("Rescan"))
    await picker.findByText("Redis replica")
    expect(box).toHaveValue("REDIS")
    expect(all).toBeChecked()
    const clear = picker.getByRole("button", { name: "Clear" })
    expect(clear.closest(".svc-search")).toContainElement(box)
    fireEvent.click(clear)
    expect(box).toHaveValue("")
    expect(box).toHaveFocus()
    expect(picker.queryByRole("button", { name: "Clear" })).toBeNull()
    expect(all).toBeChecked()
    expect(ports.scan).toHaveBeenCalledTimes(2)
    fireEvent.click(picker.getByRole("button", { name: "Close" }))
    expect(screen.getByRole("searchbox")).toHaveValue("6379")
    expect(range).toHaveAttribute("aria-pressed", "true")
    expect(stopped).toHaveAttribute("aria-pressed", "true")
  })

  it("controls each local binding for a shared service by its own runtime", async () => {
    const { mount, ports } = fixture([sample(0, "One", 19000, 9000), sample(0, "Two", 29000, 9000, "suspended")])
    mount(hosts[0])
    await screen.findByText("One")
    fireEvent.click(button("Scan remote services"))
    const picker = within(screen.getByRole("dialog"))
    await picker.findByText(/Every port is configured/)
    fireEvent.click(picker.getByRole("checkbox"))
    expect(picker.getAllByRole("row")).toHaveLength(2)
    expect(picker.getByText("127.0.0.1:29000")).toBeVisible()
    fireEvent.click(picker.getByRole("switch", { name: /Two/ }))
    await waitFor(() => expect(ports.resume).toHaveBeenCalledWith("runtime-Two"))
    expect(ports.stop).not.toHaveBeenCalled()
    expect(ports.startProfile).not.toHaveBeenCalled()
  })

  it("retries scans and shares the pending guard and runtime updates across both switches", async () => {
    const data = [sample(0, "Web", 13000, 3000)]
    const { mount, ports } = fixture(data)
    ports.scan.mockRejectedValueOnce(new Error("Scan unavailable")).mockResolvedValue([{ ...minio, remotePort: 3000 }])
    mount(hosts[0])
    await screen.findByText("Web")
    fireEvent.click(button("Scan remote services"))
    const picker = within(screen.getByRole("dialog"))
    await picker.findByText("Scan unavailable")
    fireEvent.click(button("Rescan"))
    await picker.findByText(/Every port is configured/)
    fireEvent.click(picker.getByRole("checkbox"))
    const toggle = picker.getByRole("switch")
    let finish!: () => void
    ports.stop.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
    fireEvent.click(toggle)
    fireEvent.click(toggle)
    expect(ports.stop).toHaveBeenCalledOnce()
    expect(ports.stop).toHaveBeenCalledWith("runtime-Web")
    expect(screen.getAllByRole("switch").every(item => item.hasAttribute("disabled"))).toBe(true)
    data[0] = sample(0, "Web", 13000, 3000, "stopped")
    await act(async () => finish())
    expect(toggle).toHaveAttribute("aria-checked", "false")
    fireEvent.click(picker.getByRole("button", { name: "Close" }))
    expect(screen.getByRole("switch")).toHaveTextContent("Stopped")
    expect(ports.closeWorkspace).not.toHaveBeenCalled()
  })

  it("retries failed authentication and prefills a discovered service without starting until save and start", async () => {
    const { mount, ports } = fixture()
    ports.openWorkspace.mockRejectedValueOnce(new Error("Authentication failed"))
    mount(hosts[0])
    expect(await screen.findByRole("alert")).toHaveTextContent("Authentication failed")
    fireEvent.click(button("Scan remote services"))
    await screen.findByText("MinIO")
    const picker = within(screen.getByRole("dialog"))
    fireEvent.change(picker.getByRole("searchbox"), { target: { value: "minio" } })
    expect(picker.queryByRole("switch")).toBeNull()
    fireEvent.click(picker.getByRole("button", { name: "Forward port 9000" }))
    expect(screen.queryByRole("checkbox", { name: "Show all ports" })).toBeNull()
    expect(ports.createProfile).not.toHaveBeenCalled()
    expect(screen.queryByRole("combobox", { name: "Host" })).toBeNull()
    expect(screen.getByLabelText("Remote port")).toHaveValue(9000)
    expect(screen.getByLabelText("Profile name")).toHaveValue("MinIO")
    expect(ports.startProfile).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText("Local address"), { target: { value: "0.0.0.0" } })
    expect(screen.getByText("This exposes the port to your network.")).toBeVisible()
    fireEvent.click(button("Save and start"))
    await waitFor(() => expect(ports.startProfile).toHaveBeenCalledWith("profile-1"))
    expect(ports.createProfile).toHaveBeenCalledWith(hosts[0].id, expect.objectContaining({ localAddress: "0.0.0.0", remotePort: 9000 }))
  })

  it.each([["LOCAL_PORT_IN_USE", "already in use"], ["FORWARDING_LEASE_RELEASE_FAILED", "Could not release"]])("opens %s only in Log and edits without autoStart", async (error, explanation) => {
    const rule = sample(0, "Console", 15000, 5000, "error")
    rule.runtime!.error = error
    rule.profile.autoStart = true
    const { mount, ports } = fixture([rule])
    mount(hosts[0])
    fireEvent.click(await screen.findByRole("button", { name: "5000 Console" }))
    expect(screen.getByRole("log")).toHaveTextContent(explanation)
    fireEvent.click(button("Save profile"))
    await waitFor(() => expect(ports.updateProfile).toHaveBeenCalledOnce())
    expect(ports.updateProfile.mock.calls[0][1]).not.toHaveProperty("autoStart")
    expect(ports.startProfile).not.toHaveBeenCalled()
  })

  it.each(["starting", "stopping"] as const)("keeps %s out of the Stopped filter and prevents duplicate commands", async state => {
    const row = sample(0, "Processing", 65321, 65432)
    row.runtime!.status = state
    fixture([row]).mount()
    expect(await screen.findByRole("switch")).toBeDisabled()
    expect(screen.getByText(state === "starting" ? "Starting" : "Stopping")).toBeVisible()
    expect(screen.getByTestId("count")).toHaveTextContent("0")
    fireEvent.click(screen.getByRole("button", { name: /Stopped/ }))
    expect(screen.getByText("No matches.")).toBeVisible()
  })

  it("uses profile IDs for start and runtime IDs for pause and resume", async () => {
    const { mount, ports } = fixture([...rows, sample(1, "Test", 9999, 99, "suspended")])
    mount()
    const start = await screen.findByRole("switch", { name: "PostgreSQL · Stopped · Start forwarding" })
    expect(start).toHaveTextContent("Stopped")
    expect(document.querySelector(".wire-menu,.route-state,.power")).toBeNull()
    fireEvent.click(start)
    fireEvent.click(screen.getByRole("switch", { name: "Grafana · Forwarding · Stop forwarding" }))
    fireEvent.click(screen.getByRole("switch", { name: "Test · Suspended · Resume forwarding" }))
    expect(ports.startProfile).toHaveBeenCalledWith("PostgreSQL")
    expect(ports.stop).toHaveBeenCalledWith("runtime-Grafana")
    expect(ports.resume).toHaveBeenCalledWith("runtime-Test")
  })

  it.each([true, false])("copies the actual address and validated SSH command, then asks before deleting (detail=%s)", async detail => {
    const { mount, ports } = fixture()
    const writeText = vi.fn(async () => undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } })
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true)
    mount(detail ? hosts[1] : undefined)
    fireEvent.click(await screen.findByRole("button", { name: "Copy address 127.0.0.1:23000" }))
    expect(writeText).toHaveBeenCalledWith("127.0.0.1:23000")
    fireEvent.click(button("3000 Grafana"))
    expect(screen.getByRole("dialog")).toBeVisible()
    fireEvent.change(screen.getByLabelText("Remote port"), { target: { value: "4000" } })
    writeText.mockRejectedValueOnce(new Error("Denied"))
    fireEvent.click(button("Copy SSH command"))
    expect(await screen.findByRole("alert")).toHaveTextContent("clipboard access")
    fireEvent.click(button("Copy SSH command"))
    await screen.findByText("SSH command copied")
    expect(screen.queryByRole("alert")).toBeNull()
    expect(writeText).toHaveBeenCalledWith('ssh -N -L "127.0.0.1:23000:127.0.0.1:3000" -p 22 "root@192.0.2.12"')
    for (let count = 0; count < 2; count++) {
      fireEvent.click(button("Delete profile"))
      expect(ports.removeProfile).toHaveBeenCalledTimes(count)
      if (!count) expect(screen.getByRole("dialog")).toBeVisible()
    }
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(ports.startProfile).not.toHaveBeenCalled()
  })

  it("keeps a failed delete in the editor and can stop a suspended instance without deleting its profile", async () => {
    const { mount, ports } = fixture([sample(0, "App", 8080, 80, "suspended")])
    vi.spyOn(window, "confirm").mockReturnValue(true)
    ports.removeProfile.mockRejectedValueOnce(new Error("Cannot delete"))
    mount(hosts[0])
    fireEvent.click(await screen.findByRole("button", { name: "80 App" }))
    fireEvent.click(button("Delete profile"))
    await waitFor(() => expect(screen.getByRole("log")).toHaveTextContent("Cannot delete"))
    fireEvent.click(button("Stop forwarding"))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(ports.stop).toHaveBeenCalledExactlyOnceWith("runtime-App")
    expect(ports.removeProfile).toHaveBeenCalledOnce()
  })

  it("keeps an orphan group deletable without rebinding it to a same-named host", async () => {
    const { mount, ports } = fixture([{ profile: { ...profileFixture(), hostId: "deleted" } }])
    mount()
    const group = await screen.findByRole("region", { name: /deleted/ })
    expect(within(group).getByRole("switch")).toBeDisabled()
    vi.spyOn(window, "confirm").mockReturnValue(true)
    fireEvent.click(button("8080 Web console"))
    expect(button("Save profile")).toBeDisabled()
    expect(button("Save and start")).toBeDisabled()
    fireEvent.click(button("Delete profile"))
    expect(ports.removeProfile).toHaveBeenCalledWith("profile-1")
  })

  it("discards a late scan after switching away and back and releases discovery only", async () => {
    const { bridge, ports } = fixture()
    let complete!: (items: DiscoveredPort[]) => void
    ports.scan.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    const view = renderHook(target => usePortDiscovery(bridge, target), { initialProps: { hostId: "a" } })
    await waitFor(() => expect(view.result.current.busy).toBeUndefined())
    act(() => view.result.current.scan())
    view.rerender({ hostId: "b" })
    view.rerender({ hostId: "a" })
    await act(async () => complete([minio]))
    expect(view.result.current.services).toEqual([])
    expect(new Set(ports.openWorkspace.mock.calls.map(call => call[0])).size).toBe(3)
    expect(ports.closeWorkspace).toHaveBeenCalledWith(ports.openWorkspace.mock.calls[0][0])
    view.unmount()
    expect(ports.stop).not.toHaveBeenCalled()
  })

  it("does not authenticate a restored PF target and releases a late open after leaving", async () => {
    const { bridge, ports } = fixture()
    let done!: () => void
    ports.openWorkspace.mockReturnValueOnce(new Promise(resolve => { done = () => resolve(undefined) }))
    const target = { hostId: "a", restored: true }
    const view = renderHook(() => usePortDiscovery(bridge, target))
    expect(ports.openWorkspace).not.toHaveBeenCalled()
    act(() => view.result.current.scan())
    const id = ports.openWorkspace.mock.calls[0][0]
    view.unmount()
    expect(ports.closeWorkspace).toHaveBeenCalledWith(id)
    await act(async () => done())
    expect(ports.closeWorkspace).toHaveBeenCalledTimes(2)
    expect(ports.scan).not.toHaveBeenCalled()
    expect(ports.stop).not.toHaveBeenCalled()
  })

  it("ignores an outdated overview and deduplicates repeated events", async () => {
    const { mount, ports, emit } = fixture()
    let complete!: (items: ForwardingProfileView[]) => void
    ports.listOverview.mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
    mount()
    await act(async () => { emit(); emit() })
    await act(async () => complete([]))
    expect(screen.getByText("Development API")).toBeVisible()
    expect(screen.getByTestId("count")).toHaveTextContent("5")
  })
})

describe("LegacyPortsView", () => {
  it("does not scan remote ports when the view mounts", () => {
    const scan = vi.fn(async () => [])
    const bridge = {
      ports: { scan, list: vi.fn(async () => []), start: vi.fn(), stop: vi.fn(), openAddress: vi.fn() }
    } as unknown as RockerBridge

    render(<I18nProvider><LegacyPortsView bridge={bridge} connectionId="connection" session={{ id: "local", hostId: "host", label: "Server", state: "connected", channelGeneration: 1 }} /></I18nProvider>)

    expect(screen.getByRole("button", { name: "Scan remote services" })).toBeInTheDocument()
    expect(scan).not.toHaveBeenCalled()
  })

  it("shows Resume only for a suspended forward", async () => {
    const resume = vi.fn(async () => ({
      id: "forward-1",
      connectionId: "connection",
      localAddress: "127.0.0.1",
      localPort: 3000,
      remoteAddress: "127.0.0.1",
      remotePort: 3000,
      status: "forwarding" as const
    }))
    const bridge = {
      ports: {
        scan: vi.fn(async () => [{ id: "port-3000", remoteAddress: "127.0.0.1", remotePort: 3000, source: "ss", status: "discovered" as const }]),
        list: vi.fn(async () => [{
          id: "forward-1",
          connectionId: "connection",
          localAddress: "127.0.0.1",
          localPort: 3000,
          remoteAddress: "127.0.0.1",
          remotePort: 3000,
          status: "suspended" as const
        }]),
        start: vi.fn(),
        resume,
        stop: vi.fn(),
        openAddress: vi.fn()
      }
    } as unknown as RockerBridge

    render(<I18nProvider><LegacyPortsView bridge={bridge} connectionId="connection" session={{ id: "local", hostId: "host", label: "Server", state: "connected", channelGeneration: 1 }} /></I18nProvider>)
    fireEvent.click(screen.getByRole("button", { name: "Scan remote services" }))

    const resumeButton = await screen.findByRole("button", { name: "Resume forwarding" })
    fireEvent.click(resumeButton)

    expect(resume).toHaveBeenCalledWith("forward-1")
    expect(resume).toHaveBeenCalledOnce()
  })

  it("keeps a suspended forward visible after its last terminal closes", async () => {
    const resume = vi.fn(async () => ({
      id: "forward-1",
      connectionId: "connection",
      localAddress: "0.0.0.0",
      localPort: 3000,
      remoteAddress: "127.0.0.1",
      remotePort: 3000,
      status: "forwarding" as const
    }))
    const bridge = {
      ports: {
        scan: vi.fn(async () => []),
        list: vi.fn(async () => [{
          id: "forward-1",
          connectionId: "connection",
          localAddress: "0.0.0.0",
          localPort: 3000,
          remoteAddress: "127.0.0.1",
          remotePort: 3000,
          status: "suspended" as const
        }]),
        start: vi.fn(),
        resume,
        stop: vi.fn(),
        openAddress: vi.fn()
      }
    } as unknown as RockerBridge

    render(<I18nProvider><LegacyPortsView bridge={bridge} /></I18nProvider>)

    fireEvent.click(await screen.findByRole("button", { name: "Resume forwarding" }))

    expect(resume).toHaveBeenCalledWith("forward-1")
    expect(bridge.ports.scan).not.toHaveBeenCalled()
  })
})

function profileFixture() {
  return {
    id: "profile-1",
    hostId: "host-a",
    name: "Web console",
    description: "Console",
    localAddress: "127.0.0.1" as const,
    localPort: 18080,
    remoteAddress: "127.0.0.1",
    remotePort: 8080,
    autoStart: false,
    createdAt: "2026-09-08T00:00:00.000Z",
    updatedAt: "2026-09-08T00:00:00.000Z"
  }
}
