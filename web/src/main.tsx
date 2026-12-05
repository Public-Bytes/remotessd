import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App";
import { applyTheme } from "./theme";
import { shellName } from "./shell";
import { capturePlanIntent } from "./plans";

applyTheme();
capturePlanIntent();
document.documentElement.dataset.shell = shellName;
createRoot(document.getElementById("root")!).render(<App />);
