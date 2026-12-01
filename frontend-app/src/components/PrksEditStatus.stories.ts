import type { Meta, StoryObj } from '@storybook/vue3-vite'
import PrksEditStatus from './PrksEditStatus.vue'

const meta = {
  title: 'PRKS/PrksEditStatus',
  component: PrksEditStatus,
} satisfies Meta<typeof PrksEditStatus>

export default meta
type Story = StoryObj<typeof meta>

export const Conflict: Story = {
  args: {
    status: {
      kind: 'conflict',
      message: 'This group changed in another tab or on another device after you started editing. Cancel and edit it again to see the current version.',
    },
  },
}

export const Refused: Story = {
  args: { status: { kind: 'error', message: 'Name is required.' } },
}
