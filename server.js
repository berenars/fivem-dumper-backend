const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs').promises;
const crypto = require('crypto');
const { exec } = require('child_process');
const util = require('util');
const stream = require('stream');
const axios = require('axios');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3001;
const execPromise = util.promisify(exec);

// Import decryptors
const { FiveMDecryptor } = require('./decryptor.js');
const { RPFEV2 } = require('./rpf.js');

// Middleware
const allowedOrigins = process.env.ALLOWED_ORIGINS ? 
  process.env.ALLOWED_ORIGINS.split(',') : 
  ['https://kaino.fun', 'http://localhost:5500'];

app.use(cors({
  origin: function(origin, callback) {
    if (!origin || allowedOrigins.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Configure multer for file uploads
const tempDir = path.join(__dirname, 'temp');
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const sessionId = req.body.sessionId || 'default';
    const dir = path.join(tempDir, sessionId);
    fs.mkdir(dir, { recursive: true }).then(() => cb(null, dir)).catch(err => cb(err, dir));
  },
  filename: (req, file, cb) => {
    const resourceName = req.body.resourceName || 'unknown';
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(7);
    cb(null, `${resourceName}_${timestamp}_${random}_resource.rpf`);
  }
});

const upload = multer({
  storage: storage,
  limits: {
    fileSize: parseInt(process.env.MAX_FILE_SIZE) || 100 * 1024 * 1024
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/octet-stream' || 
        file.originalname.endsWith('.rpf')) {
      cb(null, true);
    } else {
      cb(new Error('Only RPF files are allowed'));
    }
  }
});

// Ensure temp directory exists
async function ensureDirectories() {
  try {
    await fs.mkdir(tempDir, { recursive: true });
    await fs.mkdir(path.join(tempDir, 'jobs'), { recursive: true });
    await fs.mkdir(path.join(tempDir, 'sessions'), { recursive: true });
    console.log(`✓ Temp directories created at: ${tempDir}`);
  } catch (error) {
    console.error('Failed to create directories:', error);
  }
}

// Cleanup old temp files
async function cleanupOldFiles() {
  try {
    const now = Date.now();
    const cutoff = now - (60 * 60 * 1000); // 1 hour
    
    const items = await fs.readdir(tempDir);
    
    for (const item of items) {
      if (item === 'jobs' || item === 'sessions') continue;
      
      const itemPath = path.join(tempDir, item);
      const stats = await fs.stat(itemPath).catch(() => null);
      
      if (stats) {
        if (stats.isDirectory()) {
          const files = await fs.readdir(itemPath).catch(() => []);
          for (const file of files) {
            const filePath = path.join(itemPath, file);
            const fileStats = await fs.stat(filePath).catch(() => null);
            if (fileStats && fileStats.mtimeMs < cutoff) {
              await fs.unlink(filePath).catch(() => {});
            }
          }
          // Remove empty directory
          const remaining = await fs.readdir(itemPath).catch(() => []);
          if (remaining.length === 0) {
            await fs.rmdir(itemPath).catch(() => {});
          }
        } else if (stats.mtimeMs < cutoff) {
          await fs.unlink(itemPath).catch(() => {});
        }
      }
    }
  } catch (error) {
    console.error('Cleanup error:', error.message);
  }
}

// File download helper
async function downloadFile(url, outputPath) {
  const writer = fs.createWriteStream(outputPath);
  const response = await axios({
    url,
    method: 'GET',
    responseType: 'stream',
    timeout: 30000
  });
  
  response.data.pipe(writer);
  
  return new Promise((resolve, reject) => {
    writer.on('finish', resolve);
    writer.on('error', reject);
  });
}

// File exists helper
async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

// Create zip archive
async function createZipArchive(sourceDir, outputPath) {
  try {
    await execPromise(`cd "${sourceDir}" && zip -r "${outputPath}" . -x "*.git*" -x "*.DS_Store"`);
    return true;
  } catch (error) {
    console.error('Zip creation failed:', error.message);
    // Fallback: create tar.gz
    try {
      await execPromise(`cd "${sourceDir}" && tar -czf "${outputPath.replace('.zip', '.tar.gz')}" .`);
      return outputPath.replace('.zip', '.tar.gz');
    } catch (tarError) {
      console.error('Tar creation failed:', tarError.message);
      return false;
    }
  }
}

// Health check endpoint
app.get('/', (req, res) => {
  res.json({ 
    status: 'FiveM Dumper API is running',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    endpoints: {
      process: 'POST /api/process-resources',
      status: 'GET /api/job-status/:jobId',
      download: 'GET /api/download-job/:jobId'
    }
  });
});

// Main processing endpoint
app.post('/api/process-resources', async (req, res) => {
  console.log(`📥 Received request to process ${req.body.resources?.length || 0} resources`);
  
  try {
    const { resources, serverUrl, sessionId = `sess_${Date.now()}` } = req.body;
    
    if (!resources || !Array.isArray(resources) || resources.length === 0) {
      return res.status(400).json({ 
        error: 'Invalid request',
        message: 'No resources provided or invalid format'
      });
    }
    
    if (!serverUrl) {
      return res.status(400).json({ 
        error: 'Invalid request',
        message: 'Server URL is required'
      });
    }
    
    // Filter resources with RPF files
    const validResources = resources.filter(r => 
      r && r.name && r.files && r.files['resource.rpf']
    );
    
    if (validResources.length === 0) {
      return res.status(400).json({ 
        error: 'No valid resources',
        message: 'No resources with RPF files found'
      });
    }
    
    console.log(`🔄 Processing ${validResources.length} valid resources for session ${sessionId}`);
    
    // Create job
    const jobId = `job_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
    const jobDir = path.join(tempDir, 'jobs', jobId);
    await fs.mkdir(jobDir, { recursive: true });
    await fs.mkdir(path.join(jobDir, 'extracted'), { recursive: true });
    
    // Job info
    const jobInfo = {
      jobId,
      sessionId,
      totalResources: validResources.length,
      processed: 0,
      successful: 0,
      failed: 0,
      failedResources: [],
      startTime: new Date().toISOString(),
      status: 'processing',
      serverUrl: serverUrl
    };
    
    await fs.writeFile(
      path.join(jobDir, 'info.json'),
      JSON.stringify(jobInfo, null, 2)
    );
    
    // Start processing in background
    processJobInBackground(jobId, validResources, serverUrl, jobDir);
    
    // Return immediate response
    res.json({
      success: true,
      message: `Processing ${validResources.length} resources`,
      jobId: jobId,
      totalResources: validResources.length,
      statusUrl: `/api/job-status/${jobId}`,
      downloadUrl: `/api/download-job/${jobId}`,
      estimatedTime: `${Math.ceil(validResources.length * 0.5)} minutes`
    });
    
  } catch (error) {
    console.error('❌ Process resources error:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// Job status endpoint
app.get('/api/job-status/:jobId', async (req, res) => {
  try {
    const jobId = req.params.jobId;
    const jobDir = path.join(tempDir, 'jobs', jobId);
    const infoPath = path.join(jobDir, 'info.json');
    
    if (!await fileExists(infoPath)) {
      return res.status(404).json({ 
        error: 'Job not found',
        message: `Job ${jobId} does not exist or has expired`
      });
    }
    
    const jobInfo = JSON.parse(await fs.readFile(infoPath, 'utf8'));
    
    // Check for results
    const resultsPath = path.join(jobDir, 'results.json');
    if (await fileExists(resultsPath)) {
      const results = JSON.parse(await fs.readFile(resultsPath, 'utf8'));
      jobInfo.results = results;
      jobInfo.status = 'completed';
      jobInfo.endTime = new Date().toISOString();
      jobInfo.processingTime = Math.round((new Date(jobInfo.endTime) - new Date(jobInfo.startTime)) / 1000);
      
      // Update info file
      await fs.writeFile(infoPath, JSON.stringify(jobInfo, null, 2));
    }
    
    // Calculate progress
    const progress = Math.round((jobInfo.processed / jobInfo.totalResources) * 100);
    jobInfo.progress = progress;
    
    res.json(jobInfo);
    
  } catch (error) {
    console.error('❌ Job status error:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// Download results endpoint
app.get('/api/download-job/:jobId', async (req, res) => {
  try {
    const jobId = req.params.jobId;
    const jobDir = path.join(tempDir, 'jobs', jobId);
    const zipPath = path.join(jobDir, 'all_resources.zip');
    
    // Check if job exists
    const infoPath = path.join(jobDir, 'info.json');
    if (!await fileExists(infoPath)) {
      return res.status(404).json({ 
        error: 'Job not found',
        message: `Job ${jobId} does not exist or has expired`
      });
    }
    
    const jobInfo = JSON.parse(await fs.readFile(infoPath, 'utf8'));
    
    // Check if processing is complete
    if (jobInfo.status !== 'completed') {
      return res.status(400).json({ 
        error: 'Processing not complete',
        message: 'Job is still processing. Check status first.',
        statusUrl: `/api/job-status/${jobId}`
      });
    }
    
    // Check if zip exists
    if (!await fileExists(zipPath)) {
      return res.status(404).json({ 
        error: 'Results not available',
        message: 'Processed files not found. The job may have expired.'
      });
    }
    
    // Send file
    const filename = `fivem_resources_${jobId}.zip`;
    res.download(zipPath, filename, async (err) => {
      if (err) {
        console.error('❌ Download error:', err);
      }
    });
    
  } catch (error) {
    console.error('❌ Download job error:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      message: error.message 
    });
  }
});

// Test endpoint for single resource
app.post('/api/test-decrypt', upload.single('rpfFile'), async (req, res) => {
  try {
    const { resourceName, resourceUri } = req.body;
    const file = req.file;
    
    if (!file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    
    console.log(`🔬 Testing decryption for: ${resourceName}`);
    
    const decryptor = new FiveMDecryptor();
    const decryptedPath = await decryptor.decryptFile(file.path, resourceUri);
    
    if (!decryptedPath) {
      return res.status(500).json({ error: 'Decryption failed' });
    }
    
    // Check if it's a valid RPF
    const buffer = await fs.readFile(decryptedPath);
    const isValid = buffer.length >= 4 && 
                    buffer[0] === 0x52 && 
                    buffer[1] === 0x53 && 
                    buffer[2] === 0x46;
    
    // Cleanup
    await fs.unlink(file.path).catch(() => {});
    await fs.unlink(decryptedPath).catch(() => {});
    
    res.json({
      success: true,
      isValid: isValid,
      size: buffer.length,
      message: isValid ? 'Valid RPF file' : 'Invalid RPF header'
    });
    
  } catch (error) {
    console.error('❌ Test error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  console.error('❌ Server error:', err.stack);
  res.status(500).json({ 
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : 'Something went wrong'
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ 
    error: 'Endpoint not found',
    message: `Path ${req.path} does not exist`,
    availableEndpoints: ['/', '/api/process-resources', '/api/job-status/:jobId', '/api/download-job/:jobId']
  });
});

// Background job processor
async function processJobInBackground(jobId, resources, serverUrl, jobDir) {
  console.log(`🚀 Starting background job: ${jobId}`);
  
  const decryptor = new FiveMDecryptor();
  const extractor = new RPFEV2();
  const results = [];
  const infoPath = path.join(jobDir, 'info.json');
  
  try {
    for (let i = 0; i < resources.length; i++) {
      const resource = resources[i];
      const resourceName = resource.name || `resource_${i}`;
      
      console.log(`[${jobId}] Processing ${resourceName} (${i+1}/${resources.length})`);
      
      // Update job info
      let jobInfo = JSON.parse(await fs.readFile(infoPath, 'utf8'));
      jobInfo.processed = i;
      await fs.writeFile(infoPath, JSON.stringify(jobInfo, null, 2));
      
      try {
        // Download RPF file
        const rpfUrl = `${serverUrl}/files/${resourceName}/resource.rpf?hash=${resource.files['resource.rpf']}`;
        const rpfPath = path.join(jobDir, `${resourceName}_original.rpf`);
        
        console.log(`[${jobId}] Downloading from: ${rpfUrl}`);
        await downloadFile(rpfUrl, rpfPath);
        
        const stats = await fs.stat(rpfPath);
        console.log(`[${jobId}] Downloaded: ${stats.size} bytes`);
        
        // Decrypt if encrypted
        let decryptedPath = rpfPath;
        if (resource.uri) {
          decryptedPath = path.join(jobDir, `${resourceName}_decrypted.rpf`);
          const decryptResult = await decryptor.decryptFile(rpfPath, resource.uri, decryptedPath);
          
          if (!decryptResult) {
            throw new Error('Decryption failed');
          }
          
          // Remove original encrypted file
          await fs.unlink(rpfPath).catch(() => {});
        }
        
        // Extract RPF
        const outputDir = path.join(jobDir, 'extracted', resourceName);
        const extractionResult = await extractor.extractAll(decryptedPath, outputDir);
        
        // Remove decrypted RPF after extraction
        if (decryptedPath !== rpfPath) {
          await fs.unlink(decryptedPath).catch(() => {});
        }
        
        results.push({
          resourceName: resourceName,
          success: true,
          files: extractionResult.files || [],
          size: extractionResult.totalSize || 0,
          outputDir: outputDir,
          timestamp: new Date().toISOString()
        });
        
        console.log(`[${jobId}] ✅ Successfully processed ${resourceName}`);
        
        // Update successful count
        jobInfo = JSON.parse(await fs.readFile(infoPath, 'utf8'));
        jobInfo.successful = results.filter(r => r.success).length;
        await fs.writeFile(infoPath, JSON.stringify(jobInfo, null, 2));
        
      } catch (resourceError) {
        console.error(`[${jobId}] ❌ Failed to process ${resourceName}:`, resourceError.message);
        
        results.push({
          resourceName: resourceName,
          success: false,
          error: resourceError.message,
          timestamp: new Date().toISOString()
        });
        
        // Update failed count
        jobInfo = JSON.parse(await fs.readFile(infoPath, 'utf8'));
        jobInfo.failed = results.filter(r => !r.success).length;
        jobInfo.failedResources.push(resourceName);
        await fs.writeFile(infoPath, JSON.stringify(jobInfo, null, 2));
      }
    }
    
    // Save results
    await fs.writeFile(
      path.join(jobDir, 'results.json'),
      JSON.stringify(results, null, 2)
    );
    
    // Create zip archive
    const extractedDir = path.join(jobDir, 'extracted');
    const zipPath = path.join(jobDir, 'all_resources.zip');
    
    console.log(`[${jobId}] Creating zip archive...`);
    const zipResult = await createZipArchive(extractedDir, zipPath);
    
    if (!zipResult) {
      throw new Error('Failed to create zip archive');
    }
    
    // Update final job info
    const finalJobInfo = JSON.parse(await fs.readFile(infoPath, 'utf8'));
    finalJobInfo.status = 'completed';
    finalJobInfo.endTime = new Date().toISOString();
    finalJobInfo.processingTime = Math.round((new Date(finalJobInfo.endTime) - new Date(finalJobInfo.startTime)) / 1000);
    finalJobInfo.zipSize = (await fs.stat(zipPath).catch(() => ({size: 0}))).size;
    finalJobInfo.resultsSummary = {
      total: results.length,
      successful: results.filter(r => r.success).length,
      failed: results.filter(r => !r.success).length
    };
    
    await fs.writeFile(infoPath, JSON.stringify(finalJobInfo, null, 2));
    
    console.log(`[${jobId}] ✅ Job completed successfully!`);
    console.log(`[${jobId}] Results: ${results.filter(r => r.success).length}/${results.length} successful`);
    
  } catch (error) {
    console.error(`[${jobId}] ❌ Job failed:`, error);
    
    // Save error state
    try {
      const errorInfo = {
        jobId: jobId,
        status: 'failed',
        error: error.message,
        stack: error.stack,
        timestamp: new Date().toISOString(),
        processedResults: results
      };
      
      await fs.writeFile(
        path.join(jobDir, 'error.json'),
        JSON.stringify(errorInfo, null, 2)
      );
    } catch (writeError) {
      console.error(`[${jobId}] Failed to save error info:`, writeError);
    }
  }
}

// Initialize and start server
async function startServer() {
  try {
    await ensureDirectories();
    
    // Initial cleanup
    await cleanupOldFiles();
    
    // Periodic cleanup every 30 minutes
    setInterval(cleanupOldFiles, 30 * 60 * 1000);
    
    app.listen(PORT, () => {
      console.log(`🚀 FiveM Dumper Backend started successfully!`);
      console.log(`   Port: ${PORT}`);
      console.log(`   Environment: ${process.env.NODE_ENV || 'development'}`);
      console.log(`   Temp directory: ${tempDir}`);
      console.log(`   Allowed origins: ${allowedOrigins.join(', ')}`);
      console.log(`   Server URL: http://localhost:${PORT}`);
    });
    
  } catch (error) {
    console.error('❌ Failed to start server:', error);
    process.exit(1);
  }
}

// Handle graceful shutdown
process.on('SIGTERM', async () => {
  console.log('🛑 Received SIGTERM, shutting down gracefully...');
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('🛑 Received SIGINT, shutting down gracefully...');
  process.exit(0);
});

// Start the server
if (require.main === module) {
  startServer();
}