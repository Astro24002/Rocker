import "@testing-library/jest-dom/vitest"
import { vi } from "vitest"

vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null)

// jsdom does not implement the native dialog lifecycle.
HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
HTMLDialogElement.prototype.close ??= function () {
  this.open = false
  this.dispatchEvent(new Event('close'))
}
