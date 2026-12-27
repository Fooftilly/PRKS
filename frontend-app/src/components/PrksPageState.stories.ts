import type { Meta, StoryObj } from '@storybook/vue3-vite'
import PrksPageState from './PrksPageState.vue'

const meta = {
  title: 'PRKS/PrksPageState',
  component: PrksPageState,
} satisfies Meta<typeof PrksPageState>

export default meta
type Story = StoryObj<typeof meta>

export const Offline: Story = { args: { kind: 'offline', reason: 'People not available offline', page: 'People' } }
export const NotSaved: Story = { args: { kind: 'unsaved', reason: 'File not available offline' } }
export const Missing: Story = { args: { kind: 'missing', reason: 'Folder not found', record: 'folder' } }
export const Failed: Story = { args: { kind: 'failed', reason: 'People: server error 500', page: 'People' } }
