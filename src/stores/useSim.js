import { ref } from 'vue'
import { defineStore } from 'pinia'

// the sim's vehicles (npm run dev:sim): create more, delete all, restart them all; sim/index.js does the work over
// Vite's dev WebSocket. available stays false outside dev:sim, where nothing answers
export const useSimStore = defineStore('sim', () => {
    const available = ref(false)
    const count = ref(0) // vehicles in the sim
    const busy = ref(false) // a create, delete or restart is running

    import.meta.hot?.on('sim:state', (state) => {
        available.value = true
        count.value = state.count
        busy.value = state.busy
    })
    import.meta.hot?.send('sim:hello')

    const send = (event, data) => import.meta.hot?.send(event, data)

    return {
        available,
        count,
        busy,
        create: (n) => send('sim:create', { count: n }),
        clear: () => send('sim:clear'),
        restart: () => send('sim:restart'),
    }
})
