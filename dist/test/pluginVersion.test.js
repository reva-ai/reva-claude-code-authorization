"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const node_test_1 = require("node:test");
const pluginVersion_1 = require("../src/pluginVersion");
const window = { minimumSupportedVersion: '2.0.0', currentVersion: '2.0.0' };
(0, node_test_1.test)('a plugin at the minimum supported version is supported', () => {
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('2.0.0', window), true);
});
(0, node_test_1.test)('a plugin below the minimum supported version is not supported', () => {
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('1.9.9', window), false);
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('1.0.4', window), false);
});
(0, node_test_1.test)('a plugin newer than Reva\'s currentVersion is supported: there is no upper bound', () => {
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('2.0.1', window), true);
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('2.1.0', window), true);
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('3.0.0', window), true);
});
(0, node_test_1.test)('currentVersion does not affect the result', () => {
    const unparseable = { minimumSupportedVersion: '2.0.0', currentVersion: 'not-a-version' };
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('2.1.0', unparseable), true);
});
(0, node_test_1.test)('a leading v is ignored, and an invalid version is not supported', () => {
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('v2.1.0', window), true);
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('2.1', window), false);
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('latest', window), false);
    strict_1.default.equal((0, pluginVersion_1.isPluginVersionSupported)('2.1.0', { minimumSupportedVersion: '', currentVersion: '2.0.0' }), false);
});
