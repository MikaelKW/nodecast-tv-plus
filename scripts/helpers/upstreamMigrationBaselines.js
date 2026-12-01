// Shared by the migration test and the release watcher; new entries require migration validation.
module.exports = [
    {
        version: '2.1.1',
        image: 'nodecast-tv-upstream-migration-test:2.1.1',
        kind: 'upstream',
        context: 'https://github.com/technomancer702/nodecast-tv.git#3be14ef2faff81eb59f405c4641825a64f0b9c4a'
    },
    {
        version: '2.1.4',
        image: 'nodecast-tv-upstream-migration-test:2.1.4',
        kind: 'upstream',
        context: 'https://github.com/technomancer702/nodecast-tv.git#0e26a90dae211cf9ed4c7adc8941ec9fbddec972'
    }
];
