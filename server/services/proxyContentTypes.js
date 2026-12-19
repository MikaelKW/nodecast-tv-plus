'use strict';

/**
 * Response types for content that the media proxies fetch from providers.
 *
 * Proxied responses are served from the application's own origin. A provider
 * must not be able to make the browser treat them as an HTML page, so only
 * media types pass through, every response is marked `nosniff`, and a
 * sandboxing policy stops scripts if a proxied file is opened directly.
 */

const PROXY_CONTENT_SECURITY_POLICY = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";

const IMAGE_TYPES = new Set([
    'image/png',
    'image/apng',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/avif',
    'image/bmp',
    'image/x-icon',
    'image/vnd.microsoft.icon',
    // SVG logos are common. Inside <img> their scripts never run; opened
    // directly, the sandboxing policy blocks them.
    'image/svg+xml'
]);

const IMAGE_ALIASES = new Map([
    ['image/jpg', 'image/jpeg'],
    ['image/pjpeg', 'image/jpeg'],
    ['image/x-png', 'image/png'],
    ['image/x-ms-bmp', 'image/bmp'],
    ['image/ico', 'image/x-icon']
]);

const STREAM_TYPES = new Set([
    'application/vnd.apple.mpegurl',
    'application/x-mpegurl',
    'application/mpegurl',
    'audio/mpegurl',
    'audio/x-mpegurl',
    'application/mp4',
    'application/octet-stream',
    'text/vtt'
]);

function mediaType(header) {
    return String(header || '').split(';')[0].trim().toLowerCase();
}

function setProxySafetyHeaders(res) {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', PROXY_CONTENT_SECURITY_POLICY);
}

/** Express middleware form of setProxySafetyHeaders. */
function proxySafetyHeaders(_req, res, next) {
    setProxySafetyHeaders(res);
    next();
}

function startsWithBytes(bytes, signature, offset = 0) {
    if (bytes.length < offset + signature.length) return false;
    return signature.every((value, index) => bytes[offset + index] === value);
}

function looksLikeSvg(bytes) {
    const text = bytes.subarray(0, 2048).toString('utf8').replace(/^﻿/, '').trimStart().toLowerCase();
    if (!text.startsWith('<svg') && !text.startsWith('<?xml') && !text.startsWith('<!--') && !text.startsWith('<!doctype svg')) {
        return false;
    }
    return text.includes('<svg') && !text.includes('<html') && !text.includes('<body');
}

/** Identify an image from its first bytes, or return null. */
function sniffImageType(bytes) {
    if (!bytes || !bytes.length) return null;
    if (startsWithBytes(bytes, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) return 'image/png';
    if (startsWithBytes(bytes, [0xFF, 0xD8, 0xFF])) return 'image/jpeg';
    if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
    if (startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWithBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
    if (startsWithBytes(bytes, [0x66, 0x74, 0x79, 0x70], 4)) {
        const brand = bytes.subarray(8, 12).toString('latin1');
        if (brand === 'avif' || brand === 'avis') return 'image/avif';
    }
    if (startsWithBytes(bytes, [0x42, 0x4D])) return 'image/bmp';
    if (startsWithBytes(bytes, [0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
    if (looksLikeSvg(bytes)) return 'image/svg+xml';
    return null;
}

/** A declared image type the proxy can return unchanged, or null. */
function allowedImageType(header) {
    const type = mediaType(header);
    const normalized = IMAGE_ALIASES.get(type) || type;
    return IMAGE_TYPES.has(normalized) ? normalized : null;
}

/**
 * The type to return for proxied stream content. Media, playlist and
 * subtitle types pass through; anything else is returned as opaque bytes.
 * Players read these responses by content, not by declared type.
 */
function streamResponseType(header) {
    const type = mediaType(header);
    if (!type) return 'application/octet-stream';
    if (STREAM_TYPES.has(type)) return type;
    if (/^(video|audio)\/[a-z0-9.+-]+$/.test(type) && !type.endsWith('+xml')) return type;
    // Some providers label media segments as raster images.
    const image = allowedImageType(type);
    if (image && image !== 'image/svg+xml') return image;
    return 'application/octet-stream';
}

module.exports = {
    PROXY_CONTENT_SECURITY_POLICY,
    allowedImageType,
    mediaType,
    proxySafetyHeaders,
    setProxySafetyHeaders,
    sniffImageType,
    streamResponseType
};
