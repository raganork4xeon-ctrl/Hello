// server.js
const express = require('express');
const cors = require('cors');
const { body, validationResult } = require('express-validator');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';

// Helper functions
const isProduction = () => NODE_ENV === 'production';
const isDevelopment = () => NODE_ENV !== 'production';

// Database setup - Production ready path
const dbPath = isProduction() 
    ? path.join(process.cwd(), 'videos.db')
    : path.join(__dirname, 'videos.db');

// Ensure database directory exists
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
}

// Middleware
app.use(cors({
    origin: isDevelopment() 
        ? ['http://localhost:3000', 'http://127.0.0.1:3000']
        : true,
    credentials: true
}));

app.use(express.json());
app.use(express.static('public')); // Serve static files

// Security headers for production
if (isProduction()) {
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('X-XSS-Protection', '1; mode=block');
        next();
    });
}

// Request logging
app.use((req, res, next) => {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
    next();
});

// Database setup
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening database:', err);
    } else {
        console.log(`📊 Connected to SQLite database: ${dbPath}`);
    }
});

// Create videos table if it doesn't exist
db.serialize(() => {
    db.run(`
        CREATE TABLE IF NOT EXISTS videos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            url TEXT NOT NULL,
            description TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `);
    
    // Insert sample data if table is empty (only in development)
    if (isDevelopment()) {
        db.get("SELECT COUNT(*) as count FROM videos", (err, row) => {
            if (err) return;
            
            if (row.count === 0) {
                const sampleVideos = [
                    {
                        title: "Big Buck Bunny",
                        url: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4",
                        description: "A short computer-animated comedy film featuring a large and lovable rabbit."
                    },
                    {
                        title: "Elephants Dream",
                        url: "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4",
                        description: "The first open movie made entirely with open source graphics software."
                    }
                ];
                
                const stmt = db.prepare(`
                    INSERT INTO videos (title, url, description) 
                    VALUES (?, ?, ?)
                `);
                
                sampleVideos.forEach(video => {
                    stmt.run(video.title, video.url, video.description);
                });
                
                stmt.finalize();
                console.log('📝 Sample videos added to database');
            }
        });
    }
});

// Validation middleware
const validateVideoData = [
    body('title')
        .trim()
        .isLength({ min: 1, max: 200 })
        .withMessage('Title must be between 1 and 200 characters'),
    body('url')
        .trim()
        .isURL({ protocols: ['http', 'https'] })
        .withMessage('Must be a valid URL')
        .matches(/\.(mp4|webm|ogg|avi|mov|wmv|flv)$/i)
        .withMessage('URL must point to a video file'),
    body('description')
        .optional()
        .trim()
        .isLength({ max: 1000 })
        .withMessage('Description must be less than 1000 characters')
];

// Helper function to validate video URL
const validateVideoUrl = (url) => {
    return new Promise((resolve) => {
        const http = url.startsWith('https:') ? require('https') : require('http');
        
        const request = http.get(url, (response) => {
            const contentType = response.headers['content-type'];
            
            // Check if it's a video content type
            if (contentType && contentType.startsWith('video/')) {
                resolve(true);
            } else {
                resolve(false);
            }
            
            response.destroy(); // Close the response to save bandwidth
        });
        
        request.on('error', () => {
            resolve(false);
        });
        
        request.setTimeout(5000, () => {
            request.destroy();
            resolve(false);
        });
    });
};

// Routes

// Health check
app.get('/api/health', (req, res) => {
    res.json({
        success: true,
        message: 'Server is running',
        environment: NODE_ENV,
        timestamp: new Date().toISOString()
    });
});

// Get all videos
app.get('/api/videos', (req, res) => {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;
    
    db.get("SELECT COUNT(*) as total FROM videos", (err, countRow) => {
        if (err) {
            console.error('Database error:', err);
            return res.status(500).json({ 
                success: false, 
                error: 'Database error' 
            });
        }
        
        db.all(`
            SELECT * FROM videos 
            ORDER BY created_at DESC 
            LIMIT ? OFFSET ?
        `, [limit, offset], (err, rows) => {
            if (err) {
                console.error('Database error:', err);
                return res.status(500).json({ 
                    success: false, 
                    error: 'Database error' 
                });
            }
            
            res.json({
                success: true,
                data: rows,
                pagination: {
                    page,
                    limit,
                    total: countRow.total,
                    totalPages: Math.ceil(countRow.total / limit)
                }
            });
        });
    });
});

// Get single video
app.get('/api/videos/:id', (req, res) => {
    const { id } = req.params;
    
    if (!id || isNaN(id)) {
        return res.status(400).json({ 
            success: false, 
            error: 'Invalid video ID' 
        });
    }
    
    db.get("SELECT * FROM videos WHERE id = ?", [id], (err, row) => {
        if (err) {
            console.error('Database error:', err);
            return res.status(500).json({ 
                success: false, 
                error: 'Database error' 
            });
        }
        
        if (!row) {
            return res.status(404).json({ 
                success: false, 
                error: 'Video not found' 
            });
        }
        
        res.json({
            success: true,
            data: row
        });
    });
});

// Upload new video
app.post('/api/videos', validateVideoData, async (req, res) => {
    // Check for validation errors
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({
            success: false,
            error: 'Validation failed',
            details: errors.array()
        });
    }
    
    const { title, url, description = '' } = req.body;
    
    try {
        // Validate video URL
        console.log(`🔍 Validating video URL: ${url}`);
        const isValidVideo = await validateVideoUrl(url);
        
        if (!isValidVideo) {
            return res.status(400).json({
                success: false,
                error: 'Invalid video URL or video cannot be accessed'
            });
        }
        
        // Insert into database
        db.run(`
            INSERT INTO videos (title, url, description) 
            VALUES (?, ?, ?)
        `, [title, url, description], function(err) {
            if (err) {
                console.error('Database error:', err);
                return res.status(500).json({ 
                    success: false, 
                    error: 'Failed to save video' 
                });
            }
            
            // Get the inserted video
            db.get("SELECT * FROM videos WHERE id = ?", [this.lastID], (err, row) => {
                if (err) {
                    console.error('Database error:', err);
                    return res.status(500).json({ 
                        success: false, 
                        error: 'Video saved but failed to retrieve' 
                    });
                }
                
                console.log(`✅ Video uploaded successfully: ${title}`);
                res.status(201).json({
                    success: true,
                    message: 'Video uploaded successfully',
                    data: row
                });
            });
        });
        
    } catch (error) {
        console.error('Upload error:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

// Update video
app.put('/api/videos/:id', validateVideoData, async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        return res.status(400).json({
            success: false,
            error: 'Validation failed',
            details: errors.array()
        });
    }
    
    const { id } = req.params;
    const { title, url, description = '' } = req.body;
    
    if (!id || isNaN(id)) {
        return res.status(400).json({ 
            success: false, 
            error: 'Invalid video ID' 
        });
    }
    
    try {
        // Validate video URL
        const isValidVideo = await validateVideoUrl(url);
        if (!isValidVideo) {
            return res.status(400).json({
                success: false,
                error: 'Invalid video URL or video cannot be accessed'
            });
        }
        
        db.run(`
            UPDATE videos 
            SET title = ?, url = ?, description = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
        `, [title, url, description, id], function(err) {
            if (err) {
                console.error('Database error:', err);
                return res.status(500).json({ 
                    success: false, 
                    error: 'Failed to update video' 
                });
            }
            
            if (this.changes === 0) {
                return res.status(404).json({ 
                    success: false, 
                    error: 'Video not found' 
                });
            }
            
            // Get the updated video
            db.get("SELECT * FROM videos WHERE id = ?", [id], (err, row) => {
                if (err) {
                    console.error('Database error:', err);
                    return res.status(500).json({ 
                        success: false, 
                        error: 'Video updated but failed to retrieve' 
                    });
                }
                
                console.log(`📝 Video updated successfully: ${title}`);
                res.json({
                    success: true,
                    message: 'Video updated successfully',
                    data: row
                });
            });
        });
        
    } catch (error) {
        console.error('Update error:', error);
        res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
});

// Delete video
app.delete('/api/videos/:id', (req, res) => {
    const { id } = req.params;
    
    if (!id || isNaN(id)) {
        return res.status(400).json({ 
            success: false, 
            error: 'Invalid video ID' 
        });
    }
    
    db.run("DELETE FROM videos WHERE id = ?", [id], function(err) {
        if (err) {
            console.error('Database error:', err);
            return res.status(500).json({ 
                success: false, 
                error: 'Failed to delete video' 
            });
        }
        
        if (this.changes === 0) {
            return res.status(404).json({ 
                success: false, 
                error: 'Video not found' 
            });
        }
        
        console.log(`🗑️ Video deleted successfully: ID ${id}`);
        res.json({
            success: true,
            message: 'Video deleted successfully'
        });
    });
});

// Search videos
app.get('/api/videos/search/:query', (req, res) => {
    const { query } = req.params;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;
    
    if (!query || query.trim() === '') {
        return res.status(400).json({
            success: false,
            error: 'Search query is required'
        });
    }
    
    const searchQuery = `%${query.trim()}%`;
    
    db.get(`
        SELECT COUNT(*) as total FROM videos 
        WHERE title LIKE ? OR description LIKE ?
    `, [searchQuery, searchQuery], (err, countRow) => {
        if (err) {
            console.error('Database error:', err);
            return res.status(500).json({ 
                success: false, 
                error: 'Database error' 
            });
        }
        
        db.all(`
            SELECT * FROM videos 
            WHERE title LIKE ? OR description LIKE ?
            ORDER BY created_at DESC 
            LIMIT ? OFFSET ?
        `, [searchQuery, searchQuery, limit, offset], (err, rows) => {
            if (err) {
                console.error('Database error:', err);
                return res.status(500).json({ 
                    success: false, 
                    error: 'Database error' 
                });
            }
            
            res.json({
                success: true,
                data: rows,
                pagination: {
                    page,
                    limit,
                    total: countRow.total,
                    totalPages: Math.ceil(countRow.total / limit)
                },
                query: query.trim()
            });
        });
    });
});

// Error handling middleware
app.use((err, req, res, next) => {
    console.error('Unhandled error:', err);
    res.status(500).json({
        success: false,
        error: 'Internal server error'
    });
});

// 404 handler
app.use((req, res) => {
    res.status(404).json({
        success: false,
        error: 'Endpoint not found'
    });
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Video Upload Server running on port ${PORT}`);
    console.log(`📊 Environment: ${NODE_ENV}`);
    console.log(`💾 Database: ${dbPath}`);
    console.log(`🌐 Access at: http://localhost:${PORT}`);
});

// Graceful shutdown
process.on('SIGINT', () => {
    console.log('\n🛑 Shutting down server...');
    db.close((err) => {
        if (err) {
            console.error('Error closing database:', err);
        } else {
            console.log('📴 Database connection closed');
        }
        process.exit(0);
    });
});

process.on('SIGTERM', () => {
    console.log('\n🛑 Received SIGTERM, shutting down gracefully...');
    db.close((err) => {
        if (err) {
            console.error('Error closing database:', err);
        } else {
            console.log('📴 Database connection closed');
        }
        process.exit(0);
    });
});
