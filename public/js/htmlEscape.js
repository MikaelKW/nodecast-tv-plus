/**
 * Text that comes from sources, guides, identity providers or accounts is
 * inserted into HTML templates only through escapeHtml(), so it always
 * displays as text and can never add elements or attributes. The result is
 * safe in element content and in quoted attribute values.
 */
(function (scope) {
    const ENTITIES = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
        '`': '&#96;'
    };

    function escapeHtml(value) {
        if (value === null || value === undefined) return '';
        return String(value).replace(/[&<>"'`]/g, character => ENTITIES[character]);
    }

    scope.escapeHtml = escapeHtml;
    if (typeof module !== 'undefined' && module.exports) module.exports = { escapeHtml };
})(typeof window !== 'undefined' ? window : globalThis);
