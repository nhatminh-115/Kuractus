import React from 'react'
import ReactDOM from 'react-dom/client'
import '@xyflow/react/dist/style.css'
import './tokens.css'
import './styles.css'
import './desktop.css'
import App from './App'
import './v16.css'
import './v16-structure.css'
import './chat-composer.css'
import { DesktopBootGate } from './components/layout/DesktopBootGate'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <DesktopBootGate>
      {(boot) => (
        <App
          initialRuntimePhase={boot?.initialRuntimePhase ?? null}
          initialDesktopSettingsRequest={boot?.openDesktopSettingsOnMount ? 1 : 0}
        />
      )}
    </DesktopBootGate>
  </React.StrictMode>,
)
