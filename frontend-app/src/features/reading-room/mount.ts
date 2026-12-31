import { createApp } from 'vue'
import ReadingRoom from './ReadingRoom.vue'

/** The sign-in page (frontend/js/sign-in.js) keeps the place of the picture free and calls this. */
export function registerReadingRoom(target: Window): void {
  target.prksMountReadingRoom = (place) => { createApp(ReadingRoom).mount(place) }
}
