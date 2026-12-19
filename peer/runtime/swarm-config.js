const homeRouterFlag = homeRouter => homeRouter === true ? { homeRouter: true } : {};

export function msbOptions(config, homeRouter) {
  return {
    bootstrap: config.msbBootstrap, channel: config.msbChannel, dhtBootstrap: config.msbDhtBootstrap,
    storesDirectory: config.storeDirectory, storeName: 'msb', enableInteractiveMode: false,
    enableWallet: true, enableRoleRequester: false, enableValidatorObserver: config.validatorKey === undefined,
    enableTxApplyLogs: false, ...homeRouterFlag(homeRouter),
  };
}

export function subnetOptions(config, homeRouter) {
  return {
    storesDirectory: config.storeDirectory, storeName: 'peer', bootstrap: null, channel: config.subnetChannel,
    dhtBootstrap: config.peerDhtBootstrap, txContentHash: 'utf8-strict', enableInteractiveMode: false,
    replicate: true, enableUpdater: true, enableBackgroundTasks: true, enableTxlogs: false,
    apiMsgExposed: false, apiTxExposed: false, ...homeRouterFlag(homeRouter),
  };
}

export function resetOptions(config, homeRouter) {
  const reset = config.trac.reset;
  return {
    storesDirectory: config.storeDirectory, storeName: 'reset-reader', bootstrap: reset.bootstrap,
    channel: reset.channel, dhtBootstrap: reset.dhtBootstrap, txContentHash: 'utf8-strict',
    enableInteractiveMode: false, replicate: true, enableUpdater: true, enableBackgroundTasks: false,
    enableTxlogs: false, apiMsgExposed: false, apiTxExposed: false, ...homeRouterFlag(homeRouter),
  };
}
