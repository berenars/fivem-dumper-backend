const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
let chacha20;

try {
  chacha20 = require('chacha20');
  console.log('✓ ChaCha20 loaded successfully');
} catch (e) {
  console.error('❌ ChaCha20 module not found. Please install: npm install chacha20');
  console.error('   Falling back to mock decryption for testing');
  // Mock implementation for testing
  chacha20 = {
    decrypt: (key, iv, data) => {
      console.warn('⚠️ Using mock decryption - install chacha20 for real decryption');
      return Buffer.from(data); // Return original data
    }
  };
}

class FiveMDecryptor {
  constructor() {
    this.FILE_NAME = "resource.rpf";
    console.log('✓ FiveMDecryptor initialized');
  }

  xorDecrypt(encryptedData, key = 0x69) {
    try {
      const cleanHex = encryptedData.replace(/\s/g, "");
      if (cleanHex.length % 2 !== 0) {
        throw new Error('Invalid hex length');
      }
      
      const data = Buffer.from(cleanHex, 'hex');
      const result = Buffer.alloc(data.length);
      
      for (let i = 0; i < data.length; i++) {
        result[i] = data[i] ^ key;
      }
      
      return result;
    } catch (error) {
      console.error('XOR decryption failed:', error.message);
      return Buffer.alloc(0);
    }
  }

  processResourceUri(resourceUri) {
    try {
      if (!resourceUri || typeof resourceUri !== 'string') {
        throw new Error('Invalid resource URI');
      }
      
      let cleanUri = resourceUri;
      
      // Remove prefix if present
      if (cleanUri.includes('#')) {
        cleanUri = cleanUri.split('#')[1];
      }
      
      if (!cleanUri) {
        throw new Error('Empty URI after processing');
      }
      
      // Decode base64
      const raw = Buffer.from(cleanUri, 'base64');
      
      if (raw.length < 27) {
        throw new Error(`URI too short: ${raw.length} bytes`);
      }
      
      const offset = 19;
      const remaining = raw.slice(offset);
      
      if (remaining.length < 8) {
        throw new Error(`Remaining data too short: ${remaining.length} bytes`);
      }
      
      const iv = remaining.slice(remaining.length - 8);
      let key = remaining.slice(0, remaining.length - 8);
      
      // XOR decrypt the key
      const xorDecrypted = this.xorDecrypt(key.toString('hex'));
      key = xorDecrypted.slice(0, xorDecrypted.length - 2);
      
      return {
        key: key.toString('hex'),
        iv: iv.toString('hex'),
        rawLength: raw.length
      };
      
    } catch (error) {
      console.error('❌ URI processing failed:', error.message);
      return { key: '', iv: '', error: error.message };
    }
  }

  calculateChaChaKey(key, fileName = null) {
    try {
      if (!key || key.length === 0) {
        throw new Error('Empty key provided');
      }
      
      const key_raw = Buffer.from(key, 'hex');
      const hmac = crypto.createHmac('sha256', key_raw);
      hmac.update(fileName || this.FILE_NAME);
      return hmac.digest('hex');
    } catch (error) {
      console.error('❌ ChaCha key calculation failed:', error.message);
      return '';
    }
  }

  async decryptFile(encryptedFile, resourceUri, outputFile = null) {
    console.log(`\n🔓 Starting decryption: ${path.basename(encryptedFile)}`);
    
    try {
      // Read encrypted file
      const encryptedData = await fs.readFile(encryptedFile);
      console.log(`   📦 File size: ${encryptedData.length} bytes`);
      
      if (encryptedData.length === 0) {
        throw new Error('Empty file');
      }
      
      // Check if file is already decrypted (has RPF header)
      if (encryptedData.length >= 4) {
        const header = encryptedData.slice(0, 4);
        if (header[0] === 0x52 && header[1] === 0x53 && header[2] === 0x46) {
          console.log(`   ✅ File already decrypted (RPF header found)`);
          
          // If already decrypted, just return the path
          const outputPath = outputFile || encryptedFile.replace('.rpf', '_decrypted.rpf');
          if (outputFile !== encryptedFile) {
            await fs.writeFile(outputPath, encryptedData);
          }
          return outputPath;
        }
      }
      
      // Process URI for encrypted files
      if (!resourceUri) {
        console.log(`   ℹ️ No URI provided, assuming already decrypted`);
        return encryptedFile;
      }
      
      const uriData = this.processResourceUri(resourceUri);
      
      if (uriData.error || !uriData.key || !uriData.iv) {
        throw new Error(`Invalid URI data: ${uriData.error || 'missing key/iv'}`);
      }
      
      console.log(`   🔑 Key: ${uriData.key.substring(0, 16)}...`);
      console.log(`   🔐 IV: ${uriData.iv}`);
      console.log(`   📏 URI length: ${uriData.rawLength} bytes`);
      
      // Calculate ChaCha key
      const chachaKey = this.calculateChaChaKey(uriData.key);
      if (!chachaKey) {
        throw new Error('Failed to calculate ChaCha key');
      }
      
      console.log(`   🗝️ ChaCha key: ${chachaKey.substring(0, 16)}...`);
      
      // Decrypt with ChaCha20
      console.log(`   🔄 Decrypting...`);
      const decrypted = chacha20.decrypt(
        Buffer.from(chachaKey, 'hex'),
        Buffer.from(uriData.iv, 'hex'),
        encryptedData
      );
      
      console.log(`   ✅ Decrypted: ${decrypted.length} bytes`);
      
      // Validate RPF header
      if (decrypted.length >= 4) {
        const header = decrypted.slice(0, 4);
        const headerHex = header.toString('hex');
        console.log(`   📄 Header: 0x${headerHex.toUpperCase()}`);
        
        if (header[0] === 0x52 && header[1] === 0x53 && header[2] === 0x46) {
          console.log(`   🎯 VALID RPF! Version: ${header[3]}`);
        } else {
          console.warn(`   ⚠️ Unexpected header, may not be valid RPF`);
          console.warn(`     Expected: 0x52 0x53 0x46 (RSF)`);
          console.warn(`     Got: 0x${header[0].toString(16).padStart(2, '0')} 0x${header[1].toString(16).padStart(2, '0')} 0x${header[2].toString(16).padStart(2, '0')}`);
        }
      } else {
        console.warn(`   ⚠️ Decrypted data too short for header check`);
      }
      
      // Save decrypted file
      const outputPath = outputFile || 
        path.join(path.dirname(encryptedFile), `${path.basename(encryptedFile, '.rpf')}_decrypted.rpf`);
      
      await fs.writeFile(outputPath, decrypted);
      console.log(`💾 Saved to: ${outputPath}`);
      
      return outputPath;
      
    } catch (error) {
      console.error(`❌ Decryption failed for ${path.basename(encryptedFile)}:`, error.message);
      
      // Try to save error info
      try {
        const errorLog = {
          file: path.basename(encryptedFile),
          error: error.message,
          timestamp: new Date().toISOString(),
          uri: resourceUri ? resourceUri.substring(0, 50) + '...' : 'none'
        };
        
        const errorPath = encryptedFile.replace('.rpf', '_error.json');
        await fs.writeFile(errorPath, JSON.stringify(errorLog, null, 2));
      } catch (logError) {
        // Ignore log errors
      }
      
      return null;
    }
  }

  async decryptMultiple(resources, serverUrl, outputDir) {
    console.log(`\n🔄 Starting batch decryption of ${resources.length} resources`);
    
    const results = [];
    const startTime = Date.now();
    
    for (let i = 0; i < resources.length; i++) {
      const resource = resources[i];
      const resourceName = resource.name || `resource_${i}`;
      
      console.log(`\n[${i+1}/${resources.length}] Processing ${resourceName}`);
      
      try {
        const result = await this.decryptResource(resource, serverUrl, outputDir);
        results.push({
          ...result,
          success: true
        });
        
        console.log(`   ✅ Success`);
        
      } catch (error) {
        console.error(`   ❌ Failed: ${error.message}`);
        results.push({
          resourceName: resourceName,
          success: false,
          error: error.message
        });
      }
    }
    
    const totalTime = ((Date.now() - startTime) / 1000).toFixed(2);
    const successful = results.filter(r => r.success).length;
    
    console.log(`\n📊 Batch decryption complete:`);
    console.log(`   ⏱️ Time: ${totalTime}s`);
    console.log(`   ✅ Successful: ${successful}/${resources.length}`);
    console.log(`   ❌ Failed: ${results.length - successful}`);
    
    return results;
  }

  async decryptResource(resource, serverUrl, outputDir) {
    const resourceName = resource.name;
    const rpfUrl = `${serverUrl}/files/${resourceName}/resource.rpf?hash=${resource.files['resource.rpf']}`;
    
    const uriData = this.processResourceUri(resource.uri);
    const chachaKey = this.calculateChaChaKey(uriData.key);
    
    return {
      resourceName: resourceName,
      key: uriData.key,
      iv: uriData.iv,
      chachaKey: chachaKey.substring(0, 32),
      rpfUrl: rpfUrl,
      outputPath: path.join(outputDir, `${resourceName}_decrypted.rpf`),
      isEncrypted: !!resource.uri
    };
  }
}

module.exports = { FiveMDecryptor };