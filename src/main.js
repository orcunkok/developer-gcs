import { createApp } from 'vue'
import { createPinia } from 'pinia'
import piniaPluginPersistedstate from 'pinia-plugin-persistedstate'
import './style.css'
import App from './App.vue'

const pinia = createPinia()
pinia.use(piniaPluginPersistedstate)

createApp(App).use(pinia).mount('#app')
if (import.meta.env.MODE === 'test') import('../test/MockSimulation.js')
if (import.meta.env.MODE === 'sim') import('./network/connect.js') // PX4 on UDP 14550
