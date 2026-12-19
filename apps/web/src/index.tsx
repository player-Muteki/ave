import { createRoot } from "react-dom/client";
import { NativeApp } from "./native-app.jsx";
import "./style.css";
import "./desk.css";
import "./monitor.css";
import "./modal.css";
import "./narrow.css";

createRoot(document.getElementById("root")!).render(<NativeApp/>);
