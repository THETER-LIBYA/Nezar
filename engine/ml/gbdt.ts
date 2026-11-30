export interface TreeNode {
  isLeaf: boolean;
  leafValue?: number;
  featureIndex?: number;
  threshold?: number;
  left?: TreeNode;
  right?: TreeNode;
}

export interface PlattScaler {
  a: number;
  b: number;
}

export interface GBDTArtifact {
  version: string;
  baseScore: number;
  learningRate: number;
  trees: TreeNode[];
  platt: PlattScaler;
  featureMeans: number[];
  featureStds: number[];
}

export interface GBDTHyperparams {
  numTrees: number;
  maxDepth: number;
  learningRate: number;
  l2Reg: number;
  minChildWeight: number;
  gamma: number;
}

const DEFAULT_PARAMS: GBDTHyperparams = {
  numTrees: 40,
  maxDepth: 3,
  learningRate: 0.08,
  l2Reg: 2.0,
  minChildWeight: 5.0,
  gamma: 0.1,
};

function sigmoid(x: number): number {
  const clamped = Math.max(-20, Math.min(20, x));
  return 1 / (1 + Math.exp(-clamped));
}

function predictTree(node: TreeNode, row: number[]): number {
  if (node.isLeaf || node.featureIndex === undefined || node.threshold === undefined) {
    return node.leafValue ?? 0;
  }
  const val = row[node.featureIndex] ?? 0;
  if (val <= node.threshold) {
    return node.left ? predictTree(node.left, row) : 0;
  }
  return node.right ? predictTree(node.right, row) : 0;
}

function buildTree(
  X: number[][],
  gradients: number[],
  hessians: number[],
  indices: number[],
  depth: number,
  params: GBDTHyperparams
): TreeNode {
  const sumG = indices.reduce((s, i) => s + gradients[i], 0);
  const sumH = indices.reduce((s, i) => s + hessians[i], 0);
  const leafWeight = -sumG / (sumH + params.l2Reg);

  if (depth >= params.maxDepth || indices.length < 12 || sumH < params.minChildWeight * 2) {
    return { isLeaf: true, leafValue: leafWeight };
  }

  const numFeatures = X[0]?.length ?? 0;
  const parentScore = (sumG * sumG) / (sumH + params.l2Reg);
  let bestGain = 0;
  let bestFeature = -1;
  let bestThreshold = 0;
  let bestLeft: number[] = [];
  let bestRight: number[] = [];

  for (let f = 0; f < numFeatures; f++) {
    // Sort indices by feature value and evaluate quantile candidate thresholds (fast histogram-style split)
    const pairs = indices
      .map((idx) => ({ idx, val: X[idx][f] }))
      .sort((a, b) => a.val - b.val);

    const n = pairs.length;
    const step = Math.max(1, Math.floor(n / 16));

    // Prefix sums for O(N) scan
    const prefG = new Float64Array(n);
    const prefH = new Float64Array(n);
    let runG = 0;
    let runH = 0;
    for (let i = 0; i < n; i++) {
      runG += gradients[pairs[i].idx];
      runH += hessians[pairs[i].idx];
      prefG[i] = runG;
      prefH[i] = runH;
    }

    for (let pos = step - 1; pos < n - 1; pos += step) {
      // Skip duplicate boundary values
      while (pos < n - 2 && pairs[pos].val === pairs[pos + 1].val) {
        pos++;
      }
      if (pos >= n - 1) break;

      const leftH = prefH[pos];
      const rightH = sumH - leftH;
      if (leftH < params.minChildWeight || rightH < params.minChildWeight) continue;

      const leftG = prefG[pos];
      const rightG = sumG - leftG;

      const gain =
        0.5 *
          ((leftG * leftG) / (leftH + params.l2Reg) +
            (rightG * rightG) / (rightH + params.l2Reg) -
            parentScore) -
        params.gamma;

      if (gain > bestGain) {
        bestGain = gain;
        bestFeature = f;
        bestThreshold = (pairs[pos].val + pairs[pos + 1].val) * 0.5;
        bestLeft = pairs.slice(0, pos + 1).map((p) => p.idx);
        bestRight = pairs.slice(pos + 1).map((p) => p.idx);
      }
    }
  }

  if (bestFeature === -1 || bestLeft.length === 0 || bestRight.length === 0) {
    return { isLeaf: true, leafValue: leafWeight };
  }

  return {
    isLeaf: false,
    featureIndex: bestFeature,
    threshold: bestThreshold,
    left: buildTree(X, gradients, hessians, bestLeft, depth + 1, params),
    right: buildTree(X, gradients, hessians, bestRight, depth + 1, params),
  };
}

export function fitPlattScaler(rawLogits: number[], labels: number[]): PlattScaler {
  let a = 1.0;
  let b = 0.0;
  const lr = 0.05;
  const n = Math.max(1, rawLogits.length);

  for (let epoch = 0; epoch < 250; epoch++) {
    let gradA = 0;
    let gradB = 0;
    for (let i = 0; i < rawLogits.length; i++) {
      const p = sigmoid(a * rawLogits[i] + b);
      const diff = p - labels[i];
      gradA += diff * rawLogits[i];
      gradB += diff;
    }
    a -= (lr * (gradA + 0.01 * (a - 1))) / n;
    b -= (lr * (gradB + 0.01 * b)) / n;
  }

  return { a, b };
}

export class GradientBoostedClassifier {
  private artifact: GBDTArtifact;

  constructor(artifact?: GBDTArtifact) {
    if (artifact) {
      this.artifact = artifact;
    } else {
      this.artifact = {
        version: 'untrained-0.0.0',
        baseScore: 0,
        learningRate: DEFAULT_PARAMS.learningRate,
        trees: [],
        platt: { a: 1, b: 0 },
        featureMeans: [],
        featureStds: [],
      };
    }
  }

  public getArtifact(): GBDTArtifact {
    return this.artifact;
  }

  public fit(
    X: number[][],
    y: number[],
    version: string,
    hyperparams: Partial<GBDTHyperparams> = {}
  ): GBDTArtifact {
    const params: GBDTHyperparams = { ...DEFAULT_PARAMS, ...hyperparams };
    const n = X.length;
    if (n < 20) {
      throw new Error(`Insufficient training rows (${n}) to fit GBDT model.`);
    }

    const numFeatures = X[0].length;
    const featureMeans = new Array<number>(numFeatures).fill(0);
    const featureStds = new Array<number>(numFeatures).fill(1);

    for (let f = 0; f < numFeatures; f++) {
      const col = X.map((row) => row[f]);
      const mean = col.reduce((s, v) => s + v, 0) / n;
      const variance = col.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / n;
      featureMeans[f] = mean;
      featureStds[f] = Math.max(1e-6, Math.sqrt(variance));
    }

    const posRate = Math.max(0.05, Math.min(0.95, y.reduce((s, v) => s + v, 0) / n));
    const baseScore = Math.log(posRate / (1 - posRate));
    const rawPreds = new Array<number>(n).fill(baseScore);
    const trees: TreeNode[] = [];
    const allIndices = Array.from({ length: n }, (_, i) => i);

    for (let m = 0; m < params.numTrees; m++) {
      const gradients = new Array<number>(n);
      const hessians = new Array<number>(n);

      for (let i = 0; i < n; i++) {
        const p = sigmoid(rawPreds[i]);
        gradients[i] = p - y[i];
        hessians[i] = Math.max(1e-6, p * (1 - p));
      }

      const tree = buildTree(X, gradients, hessians, allIndices, 0, params);
      trees.push(tree);

      for (let i = 0; i < n; i++) {
        rawPreds[i] += params.learningRate * predictTree(tree, X[i]);
      }
    }

    // Calibrate on chronological tail 20% or full fit logits if small
    const calStart = Math.floor(n * 0.75);
    const platt = fitPlattScaler(rawPreds.slice(calStart), y.slice(calStart));

    this.artifact = {
      version,
      baseScore,
      learningRate: params.learningRate,
      trees,
      platt,
      featureMeans,
      featureStds,
    };

    return this.artifact;
  }

  public predictRawLogit(row: number[]): number {
    let score = this.artifact.baseScore;
    for (const tree of this.artifact.trees) {
      score += this.artifact.learningRate * predictTree(tree, row);
    }
    return score;
  }

  public predictProbability(row: number[]): {
    rawProbability: number;
    calibratedProbability: number;
  } {
    const logit = this.predictRawLogit(row);
    const rawProbability = sigmoid(logit);
    const calibratedProbability = sigmoid(
      this.artifact.platt.a * logit + this.artifact.platt.b
    );
    return { rawProbability, calibratedProbability };
  }
}
