import { createRoot } from "react-dom/client";
import { NativeApp } from "./native-app.jsx";
import "./style.css";
import "./desk.css";
import "./monitor.css";
import "./modal.css";
import "./narrow.css";

if (/Mac/.test(navigator.platform)) document.documentElement.dataset.mac = "";
document.documentElement.dataset.theme = localStorage.getItem("ave.theme") ?? "light";
createRoot(document.getElementById("root")!).render(<NativeApp/>);
