import { FileArchive, FileText, Folder } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import type { RemoteCopyConflict } from "../../../electron/sftp/types"
import { useI18n } from "../../i18n"
import "./remote-copy.css"

interface Props {
  conflict: RemoteCopyConflict
  host: string
  decide(choice: "copy" | "overwrite" | "cancel"): void
}

export function RemoteCopyDialog({ conflict, host, decide }: Props) {
  const { t } = useI18n()
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const [keep, setKeep] = useState(true)
  const folder = conflict.entryType === "directory"
  const Icon = folder ? Folder : /\.zip$/i.test(conflict.name) ? FileArchive : FileText
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  return <dialog className="copy-decision" ref={dialog} aria-labelledby={id} aria-describedby={id + "-target"}
    onCancel={event => { event.preventDefault(); decide("cancel") }}>
    <form onSubmit={event => { event.preventDefault(); decide(keep ? "copy" : "overwrite") }}>
      <header>
        <Icon size={folder ? 36 : 34} strokeWidth={1.6} fill={folder ? "#79ade344" : "none"} aria-hidden />
        <div>
          <strong id={id}>“<bdi>{conflict.name}</bdi>” {t("session.sftp.exists")}</strong>
          <small id={id + "-target"}>{t("session.sftp.destination")}　<bdi>{host}</bdi> · <bdi>{conflict.directory}</bdi></small>
        </div>
      </header>
      <div className="options" role="radiogroup" aria-label={t("session.sftp.copyMode")}>
        <label>
          <input type="radio" name="mode" aria-labelledby={id + "-copy"} aria-describedby={id + "-name"}
            checked={keep} onChange={() => setKeep(true)} />
          <span id={id + "-copy"}>{t("session.sftp.saveCopy")}</span>
          <small id={id + "-name"}>{t(folder ? "session.sftp.keepDirectory" : "session.sftp.keepFile")} <bdi>{conflict.copyName}</bdi></small>
        </label>
        <label>
          <input type="radio" name="mode" aria-labelledby={id + "-change"} aria-describedby={id + "-effect"}
            checked={!keep} onChange={() => setKeep(false)} />
          <span id={id + "-change"}>{t(folder ? "session.sftp.merge" : "session.sftp.overwriteFile")}</span>
          <small id={id + "-effect"}>{t(folder ? "session.sftp.mergeEffect" : "session.sftp.overwriteEffect")}</small>
        </label>
      </div>
      <footer>
        <button type="button" onClick={() => decide("cancel")}>{t("session.sftp.cancelCopy")}</button>
        <button type="submit" data-overwrite={!keep}>{t(keep ? "session.sftp.confirmCopy" : folder ? "session.sftp.confirmMerge" : "session.sftp.confirmOverwrite")}</button>
      </footer>
    </form>
  </dialog>
}
