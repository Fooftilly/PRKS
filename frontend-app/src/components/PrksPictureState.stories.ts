import type { Meta, StoryObj } from '@storybook/vue3-vite'
import PrksPictureState from './PrksPictureState.vue'

const meta = {
  title: 'PRKS/PrksPictureState',
  component: PrksPictureState,
} satisfies Meta<typeof PrksPictureState>

export default meta
type Story = StoryObj<typeof meta>

export const FirstBook: Story = { args: { picture: 'first-book', heading: 'Your library is empty', message: 'Add your first PDF.' } }
export const Tray: Story = { args: { picture: 'tray', heading: 'All done', message: 'No PDFs are waiting. New uploads land here.' } }
export const Search: Story = { args: { picture: 'shelf-search', heading: 'No match for “kant”', message: 'Check the spelling, or search all fields.' } }
export const Connections: Story = { args: { picture: 'connections', heading: 'Your ideas will meet here' } }
