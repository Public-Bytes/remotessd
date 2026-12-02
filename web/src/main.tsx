import { createRoot } from "react-dom/client";
import "@fontsource/lexend/400.css";
import "@fontsource/lexend/500.css";
import "@fontsource/lexend/600.css";
import "./styles.css";
import { App } from "./App";
import { applyTheme } from "./theme";
import { shellName } from "./shell";
import { capturePlanIntent } from "./plans";

applyTheme();
capturePlanIntent();
document.documentElement.dataset.shell = shellName;
createRoot(document.getElementById("root")!).render(<App />);
