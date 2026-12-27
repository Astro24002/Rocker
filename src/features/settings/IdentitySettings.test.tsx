import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n'
import { IdentitySettings } from './IdentitySettings'

it('shows references, requires confirmation and checks new key names before save', async () => {
  const library = {
    list: async () => [
      { id: 'team', label: 'Team', file: 'id_ed25519', type: 'ED25519', hosts: ['G11'] },
      { id: 'old', label: 'Old', file: 'id_rsa', type: 'RSA', hosts: [] }
    ],
    save: vi.fn(), remove: vi.fn(), revealPassword: vi.fn(), hasPassword: vi.fn()
  }
  render(<I18nProvider><IdentitySettings library={library} chooseFile={async () => '/fixture/new_key'}/></I18nProvider>)
  const button = (name: string) => screen.getByRole('button', { name })
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Team' }))
  expect(screen.getByRole('status')).toHaveTextContent('Unlink first G11')
  expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  fireEvent.click(button('Remove Old'))
  expect(library.remove).not.toHaveBeenCalled()
  fireEvent.click(button('Remove'))
  expect(library.remove).toHaveBeenCalledWith('old')
  await waitFor(() => expect(button('Add key')).toBeEnabled())
  fireEvent.click(button('Add key'))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' TEAM ' } })
  expect(screen.getByRole('alert')).toHaveTextContent('Name already used')
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Work' } })
  fireEvent.click(screen.getByText('Choose file'))
  await screen.findByText('new_key')
  expect(screen.queryByText('/fixture/new_key')).toBeNull()
  fireEvent.click(button('Save credential'))
  await screen.findByRole('button', { name: 'Add key' })
  expect(library.save).toHaveBeenCalledWith(expect.objectContaining({ label: 'Work', path: '/fixture/new_key' }))
})
