import dotenv from "dotenv";
import { resolveProjectPath } from "../utils/project-root.js";

dotenv.config({ path: resolveProjectPath(".env") });
