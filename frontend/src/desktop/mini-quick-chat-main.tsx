import React from "react";
import ReactDOM from "react-dom/client";
import { MiniQuickChat } from "./MiniQuickChat";
import { miniQuickChatDesktop } from "./runtime";
import "../styles/fonts.css";
import "../styles/tokens.css";
import "../reset.css";
import "../styles/components.css";
import "../composer/composer.css";
import "./mini-quick-chat.css";

document.documentElement.dataset.minicodeWindowType = "electron";
document.documentElement.dataset.minicodeWindowKind = "mini-quick-chat";
const api = miniQuickChatDesktop();
if (api) ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode><MiniQuickChat api={api} /></React.StrictMode>,
);
