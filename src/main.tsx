import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { I18nProvider } from "./i18n";
import { AppSettingsProvider } from "./settingsStore";
import "./styles.css";
import { registerAppShell } from "./notifications";
import { keepSpinnersInStep } from "./utils/spinBeat";

if (window.bridgeDesktop?.isElectron) {
  document.body.classList.add("is-electron");
}

registerAppShell();
keepSpinnersInStep(document);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <I18nProvider>
      <AppSettingsProvider>
        <App />
      </AppSettingsProvider>
    </I18nProvider>
  </React.StrictMode>
);
