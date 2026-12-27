export {};

declare global {
  type NeuraiCreateTransactionTagOperation = 'tag' | 'untag';
  type NeuraiCreateTransactionFreezeOperation = 'freeze' | 'unfreeze';
  type NeuraiCreateTransactionNullAssetDestinationMode = 'strict' | 'hash20';

  /**
   * NIP-040 asset payload marker. The chain decides which one new asset
   * outputs must carry and the node reports it as
   * `getblockchaininfo.asset_marker`; it is never inferred here. Omitting it
   * falls back to the legacy `rvn`, which a chain past activation rejects.
   */
  type NeuraiCreateTransactionAssetMarker = 'rvn' | 'xna';

  /**
   * Transaction-level marker: reaches every asset output the builder creates.
   * A per-output `assetMarker` takes precedence over it.
   */
  interface NeuraiCreateTransactionMarkerOptions {
    assetMarker?: NeuraiCreateTransactionAssetMarker;
  }

  interface NeuraiCreateTransactionTxInput {
    txid: string;
    vout: number;
    sequence?: number;
    scriptSigHex?: string;
  }

  interface NeuraiCreateTransactionBuiltTransaction {
    rawTx: string;
    outputs: Array<{
      valueSats: bigint;
      scriptPubKeyHex: string;
    }>;
  }

  interface NeuraiCreateTransactionXnaEnvelope {
    burnAddress?: string;
    burnAmountSats?: bigint | number;
    xnaChangeAddress?: string;
    xnaChangeSats?: bigint | number;
  }

  interface NeuraiCreateTransactionTxPaymentOutput {
    address: string;
    valueSats: bigint | number;
  }

  interface NeuraiCreateTransactionTransferOutput {
    address: string;
    assetName: string;
    amountRaw: bigint | number;
    assetMarker?: NeuraiCreateTransactionAssetMarker;
  }

  /** A transaction as the codec reads it (any version; `vrefin` is NIP-014, version 3). */
  interface NeuraiCreateTransactionDecodedTransaction {
    version: number;
    inputs: Array<{
      txid: string;
      vout: number;
      scriptSigHex: string;
      sequence: number;
      /** Witness stack, one hex string per element. Absent/empty = no witness. */
      witness?: string[];
    }>;
    outputs: Array<{ valueSats: bigint; scriptPubKeyHex: string }>;
    vrefin: Array<{ txid: string; vout: number }>;
    locktime: number;
  }

  interface NeuraiCreateTransactionPsbtPartialSig {
    pubkeyHex: string;
    signatureHex: string;
  }

  interface NeuraiCreateTransactionDecodedPsbtInput {
    previousTx?: string;
    witnessUtxo?: { scriptPubKeyHex: string; valueSats: bigint };
    partialSig: NeuraiCreateTransactionPsbtPartialSig[];
    sighashType?: number;
    redeemScript?: string;
    witnessScript?: string;
    bip32Derivation: Array<{ masterFingerprintHex: string; pubkeyHex: string; path: string }>;
    finalScriptSig?: string;
    finalScriptWitness?: string[];
    unknown: Array<{ keyHex: string; valueHex: string }>;
  }

  /** Neurai PSBT profile (BIP-174 version 0, Neurai transaction serialization). */
  interface NeuraiCreateTransactionDecodedPsbt {
    unsignedTx: NeuraiCreateTransactionDecodedTransaction;
    txid: string;
    inputs: NeuraiCreateTransactionDecodedPsbtInput[];
    outputs: Array<{ redeemScript?: string; witnessScript?: string; unknown: Array<{ keyHex: string; valueHex: string }> }>;
    unknown: Array<{ keyHex: string; valueHex: string }>;
  }

  interface NeuraiCreateTransactionStatic {
    encodeDestinationScript(address: string): Uint8Array;
    satoshisToDecimal(value: bigint): string;
    assertSeldonDeposit(hex: string, terms: { previousTx: string; vout: number; amount: bigint; fee: bigint }): void;
    parseTransaction(hex: string): NeuraiCreateTransactionDecodedTransaction;
    serializeTransaction(tx: NeuraiCreateTransactionDecodedTransaction, options?: { includeWitness?: boolean }): string;
    computeTxid(txOrHex: NeuraiCreateTransactionDecodedTransaction | string): string;

    /** Every PSBT function takes base64, hex or bytes and returns base64. */
    decodePsbt(psbt: string | Uint8Array): NeuraiCreateTransactionDecodedPsbt;
    combinePsbts(base: string | Uint8Array, ...others: Array<string | Uint8Array>): string;
    finalizePsbt(psbt: string | Uint8Array, options?: { inputs?: 'all' | number[] }): string;
    extractPsbtTransaction(
      psbt: string | Uint8Array,
      options?: { allowIncomplete?: boolean }
    ): { hex: string; txid: string; incomplete: number[] };
    getPsbtPreviousOutput(
      decoded: NeuraiCreateTransactionDecodedPsbt,
      index: number
    ): { scriptPubKeyHex: string; valueSats: bigint };

    /** Exact: throws on more than 8 decimals, float artifacts, empty or negative input. */
    xnaToSatoshis(amount: number | string): bigint;
    assetUnitsToRaw(amount: number | string): bigint;
    inferNetworkFromAnyAddress(address: string): string;
    getBurnAddressForOperation(network: string, operation: string): string;
    createFromOperation(build: {
      operationType: string;
      params: Record<string, unknown>;
    }): NeuraiCreateTransactionBuiltTransaction;

    createPaymentTransaction(params: {
      version?: number;
      locktime?: number;
      inputs: NeuraiCreateTransactionTxInput[];
      payments: NeuraiCreateTransactionTxPaymentOutput[];
    }): NeuraiCreateTransactionBuiltTransaction;

    createStandardAssetTransferTransaction(params: {
      version?: number;
      locktime?: number;
      inputs: NeuraiCreateTransactionTxInput[];
      payments?: NeuraiCreateTransactionTxPaymentOutput[];
      transfers?: NeuraiCreateTransactionTransferOutput[];
    } & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createIssueAssetTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      toAddress: string;
      assetName: string;
      quantityRaw: bigint | number;
      units?: number;
      reissuable?: boolean;
      ipfsHash?: string;
      includeOwnerOutput?: boolean;
      ownerTokenAddress?: string;
      ownerTokenName?: string;
    } & NeuraiCreateTransactionXnaEnvelope & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createIssueSubAssetTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      toAddress: string;
      assetName: string;
      quantityRaw: bigint | number;
      units?: number;
      reissuable?: boolean;
      ipfsHash?: string;
      parentOwnerAddress?: string;
    } & NeuraiCreateTransactionXnaEnvelope & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createIssueDepinTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      toAddress: string;
      assetName: string;
      quantityRaw: bigint | number;
      ipfsHash?: string;
      ownerTokenAddress?: string;
      reissuable?: boolean;
    } & NeuraiCreateTransactionXnaEnvelope & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createIssueUniqueAssetTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      toAddress: string;
      rootName: string;
      assetTags: string[];
      ipfsHashes?: Array<string | undefined>;
      ownerTokenAddress?: string;
    } & NeuraiCreateTransactionXnaEnvelope & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createIssueQualifierTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      toAddress: string;
      assetName: string;
      quantityRaw: bigint | number;
      ipfsHash?: string;
      rootChangeAddress?: string;
      changeQuantityRaw?: bigint | number;
    } & NeuraiCreateTransactionXnaEnvelope & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createIssueRestrictedTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      toAddress: string;
      assetName: string;
      quantityRaw: bigint | number;
      verifierString: string;
      units?: number;
      reissuable?: boolean;
      ipfsHash?: string;
      ownerChangeAddress?: string;
    } & NeuraiCreateTransactionXnaEnvelope & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createReissueTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      toAddress: string;
      assetName: string;
      quantityRaw: bigint | number;
      units?: number;
      reissuable?: boolean;
      ipfsHash?: string;
      ownerChangeAddress?: string;
    } & NeuraiCreateTransactionXnaEnvelope & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createReissueRestrictedTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      toAddress: string;
      assetName: string;
      quantityRaw: bigint | number;
      units?: number;
      verifierString?: string;
      reissuable?: boolean;
      ipfsHash?: string;
      ownerChangeAddress?: string;
    } & NeuraiCreateTransactionXnaEnvelope & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createQualifierTagTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      qualifierName: string;
      operation: NeuraiCreateTransactionTagOperation;
      targetAddresses: string[];
      burnAddress: string;
      burnAmountSats: bigint | number;
      xnaChangeAddress: string;
      xnaChangeSats: bigint | number;
      qualifierChangeAddress: string;
      qualifierChangeAmountRaw: bigint | number;
      nullAssetDestinationMode?: NeuraiCreateTransactionNullAssetDestinationMode;
    } & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createFreezeAddressesTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      assetName: string;
      operation: NeuraiCreateTransactionFreezeOperation;
      targetAddresses: string[];
      ownerChangeAddress: string;
      xnaChangeAddress?: string;
      xnaChangeSats?: bigint | number;
      nullAssetDestinationMode?: NeuraiCreateTransactionNullAssetDestinationMode;
    } & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;

    createFreezeAssetTransaction(params: {
      inputs: NeuraiCreateTransactionTxInput[];
      assetName: string;
      operation: NeuraiCreateTransactionFreezeOperation;
      ownerChangeAddress: string;
      xnaChangeAddress?: string;
      xnaChangeSats?: bigint | number;
    } & NeuraiCreateTransactionMarkerOptions): NeuraiCreateTransactionBuiltTransaction;
  }

  var NeuraiCreateTransaction: NeuraiCreateTransactionStatic;
}
