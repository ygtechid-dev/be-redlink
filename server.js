import express from "express";
import cors from "cors";
import { exec } from "child_process";
import fs from "fs";
import path from "path";

const app = express();
const PORT = process.env.PORT || 3007;

// ✅ CORS Middleware - HARUS SEBELUM routes lain
app.use(
  cors({
    origin: "*", // atau specify: ["https://redlink.web.id", "http://localhost:3000"]
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  })
);

// ✅ Body parser
app.use(express.json());

// 🧰 Helper for timestamped logs
const log = (msg, type = "info") => {
  const colors = {
    info: "\x1b[36m%s\x1b[0m",
    success: "\x1b[32m%s\x1b[0m",
    warn: "\x1b[33m%s\x1b[0m",
    error: "\x1b[31m%s\x1b[0m",
  };
  const time = new Date().toISOString().replace("T", " ").split(".")[0];
  console.log(colors[type] || "%s", `[${time}] ${msg}`);
};

// 🔹 Find available Docker port
const findAvailablePort = async (start = 6800, end = 6999) => {
  return new Promise((resolve, reject) => {
    exec("docker ps --format '{{.Ports}}'", (err, stdout) => {
      if (err) return reject(err);
      const used = stdout
        .split("\n")
        .map((l) => l.match(/0\.0\.0\.0:(\d+)->/))
        .filter(Boolean)
        .map((m) => parseInt(m[1]));
      for (let p = start; p <= end; p++) {
        if (!used.includes(p)) return resolve(p);
      }
      reject(new Error("No available ports"));
    });
  });
};

// ✅ Health check
app.get("/", (_, res) => {
  log("✅ Health check OK");
  res.json({ status: "ok", message: "🚀 Builder API running" });
});

// ✅ Check if published file exists
app.post("/api/builder/check-published", async (req, res) => {
  try {
    const { username, builder_id } = req.body;
    if (!username || !builder_id) {
      return res.status(400).json({ error: "Missing username or builder_id" });
    }

    const filePath = `/var/www/sites/${username}/${builder_id}/index.html`;
    const exists = fs.existsSync(filePath);

    log(`🔍 Check file ${filePath}: ${exists ? "EXISTS" : "NOT FOUND"}`);

    res.json({
      success: true,
      exists,
      path: filePath,
    });
  } catch (err) {
    log(`❌ Check published error: ${err.message}`, "error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ✅ Create new Silex builder
app.post("/api/builder/create", async (req, res) => {
  try {
    const { username, port } = req.body;
    if (!username)
      return res.status(400).json({ error: "Missing username" });

    const image = "silexlabs/silex";
    const container = `silex_${username}`;
    const usePort = port || (await findAvailablePort());

    log(`🧱 Starting builder for user: ${username} on port ${usePort}`);

    // Stop old container if exists
    log(`🔍 Checking old container ${container}...`);
    exec(`docker rm -f ${container}`, () => {
      const cmd = `docker run -d --name ${container} -p ${usePort}:6805 ${image}`;
      log(`🚀 Running Docker command: ${cmd}`);

      exec(cmd, (err, stdout, stderr) => {
        if (err) {
          log(`❌ Docker run failed: ${stderr}`, "error");
          return res.status(500).json({
            error: "Docker run failed",
            details: stderr,
          });
        }

        log(`✅ Builder ${container} is running on port ${usePort}`, "success");
        res.json({
          success: true,
          username,
          container,
          port: usePort,
          builder_url: `http://84.247.151.106:${usePort}`,
        });
      });
    });
  } catch (err) {
    log(`🔥 Internal error: ${err.message}`, "error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// ✅ Publish builder result
app.post("/api/builder/publish", async (req, res) => {
  try {
    const { username, builder_id } = req.body;
    if (!username || !builder_id)
      return res.status(400).json({ error: "Missing username or builder_id" });

    const container = `silex_${username}`;
    const targetDir = `/var/www/sites/${username}/${builder_id}`;

    log(`📦 Starting publish for ${username} (${builder_id})`);
    
    // ✅ Cek apakah container running
    exec(`docker ps -q -f name=${container}`, (err, stdout) => {
      if (!stdout.trim()) {
        log(`❌ Container ${container} is not running`, "error");
        return res.status(404).json({ 
          error: "Container not running",
          container,
          message: "Please start the builder first"
        });
      }

      log(`✅ Container ${container} is running`);
      
      // Create destination directory
      exec(`mkdir -p ${targetDir}`, async (mkdirErr) => {
        if (mkdirErr) {
          log(`❌ Failed to create target folder: ${mkdirErr}`, "error");
          return res.status(500).json({ error: "Failed to create folder" });
        }

        log(`✅ Target directory created: ${targetDir}`);

        const possiblePaths = [
          "/silex/silex/hosting",
          "/silex/hosting",
          "/silex/public",
          "/silex",
        ];
        let foundPath = null;

        // Detect hosting folder
        for (const p of possiblePaths) {
          const checkCmd = `docker exec ${container} test -d ${p} && echo "found"`;
          const found = await new Promise((resolve) =>
            exec(checkCmd, (_, stdout) => {
              log(`🔍 Checking path ${p}: ${stdout.includes("found") ? "FOUND" : "NOT FOUND"}`);
              resolve(stdout.includes("found"));
            })
          );
          if (found) {
            foundPath = p;
            break;
          }
        }

        if (!foundPath) {
          log(`❌ No hosting folder found in ${container}`, "error");
          return res.status(404).json({
            error: "Hosting folder not found in container",
            container,
            message: "Please create a website in the builder first"
          });
        }

        log(`✅ Found publish folder: ${foundPath}`);

        // Copy files
        const copyCmd = `docker cp ${container}:${foundPath}/. ${targetDir}`;
        log(`📤 Copying files: ${copyCmd}`);

        exec(copyCmd, (err, stdout, stderr) => {
          if (err) {
            log(`❌ Copy failed: ${stderr}`, "error");
            return res.status(500).json({
              error: "Failed to copy published site",
              details: stderr,
            });
          }

          // ✅ Set permission untuk Caddy (bukan www-data)
          exec(`chown -R caddy:caddy ${targetDir} && chmod -R 755 ${targetDir}`, (permErr) => {
            if (permErr) {
              log(`⚠️  Permission warning: ${permErr.message}`, "warn");
            }

            log(`✅ Permission set to caddy:caddy`);

            // ✅ Auto-detect HTML file dan buat symlink jika perlu
            exec(`ls ${targetDir}/*.html 2>/dev/null | head -n 1`, (lsErr, htmlFile) => {
              let finalUrl = `https://sites.redlink.web.id/sites/${username}/${builder_id}/index.html`;
              
              if (lsErr || !htmlFile.trim()) {
                log(`⚠️  No HTML files found in ${targetDir}`, "warn");
              } else {
                const fileName = path.basename(htmlFile.trim());
                log(`✅ Found HTML file: ${fileName}`);
                
                // Jika bukan index.html, buat symlink
                if (fileName !== 'index.html') {
                  exec(`cd ${targetDir} && ln -sf ${fileName} index.html && chown -h caddy:caddy index.html`, (linkErr) => {
                    if (linkErr) {
                      log(`⚠️  Failed to create symlink: ${linkErr.message}`, "warn");
                      finalUrl = `https://sites.redlink.web.id/sites/${username}/${builder_id}/${fileName}`;
                    } else {
                      log(`✅ Created symlink: index.html -> ${fileName}`);
                    }
                  });
                }
              }

              log(`✅ Publish complete → ${targetDir}`, "success");

              res.json({
                success: true,
                username,
                builder_id,
                publish_path: targetDir,
                public_url: finalUrl,
              });
            });
          });
        });
      });
    });
  } catch (err) {
    log(`🔥 Publish error: ${err.message}`, "error");
    res.status(500).json({ error: "Internal server error" });
  }
});

// Start server
app.listen(PORT, () => {
  log(`🔥 Builder API running at http://localhost:${PORT}`);
});