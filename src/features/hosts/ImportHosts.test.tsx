import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n'
import { reviewImport, type ImportRow } from '../../shared/host-import'
import { ImportHosts } from './ImportHosts'

function row(name: string, index: number): ImportRow {
  return { index, name, sourceName: name, host: 'node.example', username: 'ops', line: index + 2, port: '22',
    authMethod: 'password', via: [], hasPassword: true, hasPassphrase: false, keyAvailable: false, agentAllowed: false }
}

async function open(rows: ImportRow[]) {
  const api = { previewImport: vi.fn().mockResolvedValue({ name: 'example.csv', type: 'CSV', rows, token: 'preview', existingNames: ['Lab'] }),
    chooseImportKey: vi.fn(), commitImport: vi.fn().mockResolvedValue([]), cancelImport: vi.fn().mockResolvedValue(undefined) }
  render(<I18nProvider><ImportHosts api={api} onClose={vi.fn()} onImported={vi.fn()} /></I18nProvider>)
  fireEvent.click(screen.getByText('Choose file'))
  await screen.findByText('example.csv')
  return api
}

describe('Import Hosts', () => {
  it('reserves later names and avoids normalized, nested or truncated collisions', () => {
    const long = 'x'.repeat(256)
    const reviewed = reviewImport(['Lab', 'Ｌａｂ', 'Lab (1)', 'Lab (1)', long].map(row), ['lab', long])
    expect(reviewed.map(r => r.suggestion)).toEqual(['Lab (2)', 'Ｌａｂ (3)', undefined, 'Lab (4)', 'x'.repeat(252) + ' (1)'])
  })
  it('fixes, selects, undoes and commits only checked hosts after a second confirmation', async () => {
    const api = await open([row('Lab', 0), { ...row('Node', 1), port: '0' }, row('Lab (1)', 2)])
    fireEvent.click(screen.getByText(/Rename all duplicates/))
    expect(screen.getByDisplayValue('Lab (2)')).toBeVisible()
    fireEvent.click(screen.getByText('Undo'))
    fireEvent.click(screen.getByText('Use Lab (2)'))
    fireEvent.change(screen.getByLabelText('Port · Line 3'), { target: { value: '2200' } })
    fireEvent.blur(screen.getByLabelText('Port · Line 3'))
    fireEvent.click(screen.getByLabelText('Lab (1)'))
    fireEvent.click(screen.getByLabelText(/Include passwords and passphrases \(2\)/))
    fireEvent.click(screen.getByText('Import 2 hosts'))
    expect(api.commitImport).not.toHaveBeenCalled()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Include login credentials?' })).getByText('Cancel'))
    expect(api.commitImport).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('Import 2 hosts'))
    fireEvent.click(screen.getByText('Confirm import'))
    expect(api.commitImport).toHaveBeenCalledWith({ token: 'preview', includeCredentials: true, selected: [
      expect.objectContaining({ name: 'Lab (2)' }), expect.objectContaining({ name: 'Node', port: '2200' })
    ] })
  })
  it('keeps edits on failed replacement, replaces instead of appending and never commits on cancel', async () => {
    const api = await open([row('Old', 0)])
    const name = screen.getByDisplayValue('Old')
    fireEvent.change(name, { target: { value: 'Edited' } }); fireEvent.blur(name)
    api.previewImport.mockRejectedValueOnce(new Error('SSH config header at line 1'))
    const replace = () => {
      fireEvent.click(screen.getByText('Change file'))
      fireEvent.click(within(screen.getByRole('dialog', { name: 'Change file?' })).getByText('Change file'))
    }
    replace()
    await screen.findByRole('alert')
    expect(name).toHaveValue('Edited')
    api.previewImport.mockResolvedValueOnce({ name: 'new.tsv', type: 'TSV', rows: [row('New', 0)], existingNames: [], token: 'next' })
    replace()
    await screen.findByText('new.tsv')
    expect(screen.queryByDisplayValue('Edited')).toBeNull()
    fireEvent.click(screen.getByText('Cancel'))
    expect(api.cancelImport).toHaveBeenCalledWith('next')
    expect(api.commitImport).not.toHaveBeenCalled()
  })
  it('repairs missing keys and resets credential consent on selection changes', async () => {
    const api = await open([{ ...row('Jump', 0), authMethod: 'privateKey' }, { ...row('Box', 1), via: [0] }])
    fireEvent.click(screen.getByText('Key'))
    const auth = within(screen.getByRole('dialog', { name: 'Edit sign-in' }))
    fireEvent.click(auth.getByText('Password'))
    fireEvent.click(auth.getByText('Apply'))
    fireEvent.click(screen.getByLabelText(/Include passwords/))
    fireEvent.click(screen.getByLabelText('Jump'))
    expect(screen.getByLabelText('Box')).not.toBeChecked()
    fireEvent.click(screen.getByLabelText('Box'))
    expect(screen.getByLabelText('Jump')).toBeChecked()
    fireEvent.click(screen.getByText('Import 2 hosts'))
    expect(api.commitImport).toHaveBeenCalledWith(expect.objectContaining({ includeCredentials: false }))
  })
})
