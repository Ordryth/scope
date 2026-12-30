// Machine regions from https://docs.cloud.google.com/compute/docs/gpus/gpu-regions-zones.
// A billing SKU can cover regions where the machine is not offered.
export const gcpMachineRegions = {
  'N1+T4': 'asia-east1 asia-east2 asia-northeast1 asia-northeast3 asia-south1 asia-southeast1 asia-southeast2 australia-southeast1 europe-central2 europe-west1 europe-west2 europe-west3 europe-west4 me-west1 northamerica-northeast1 southamerica-east1 us-central1 us-east1 us-east4 us-west1 us-west2 us-west3 us-west4'.split(' '),
  'N1+P4': 'asia-southeast1 australia-southeast1 europe-west4 northamerica-northeast1 us-central1 us-east4 us-west2'.split(' '),
  'N1+V100': 'asia-east1 europe-west4 us-central1 us-east1 us-west1'.split(' '),
  'G2': 'asia-east1 asia-northeast1 asia-northeast3 asia-south1 asia-southeast1 europe-west1 europe-west2 europe-west3 europe-west4 europe-west6 me-central2 northamerica-northeast1 northamerica-northeast2 us-central1 us-east1 us-east4 us-west1 us-west4'.split(' '),
  'A2 Standard': 'asia-northeast1 asia-northeast3 asia-southeast1 europe-west4 me-west1 us-central1 us-east1 us-west1 us-west3 us-west4'.split(' '),
  'A2 Ultra': 'asia-southeast1 europe-west4 us-central1 us-east4 us-east5'.split(' '),
  'A3 High': 'asia-east1 asia-northeast1 asia-northeast3 asia-south1 asia-south2 asia-southeast1 australia-southeast2 europe-west1 europe-west2 europe-west3 europe-west4 europe-west9 us-central1 us-east4 us-east5 us-west1 us-west4'.split(' '),
  'A3 Ultra': 'asia-south1 asia-south2 europe-west1 europe-west4 us-central1 us-east4 us-south1 us-west1'.split(' '),
  'A4': 'asia-northeast1 asia-south2 asia-southeast1 europe-north1 europe-west1 europe-west4 us-central1 us-east1 us-east4 us-south1 us-west2 us-west3'.split(' '),
  'G4': 'asia-east1 asia-northeast1 asia-northeast3 asia-south1 asia-south2 asia-southeast1 asia-southeast2 australia-southeast2 europe-north1 europe-west1 europe-west10 europe-west2 europe-west4 europe-west8 me-central2 southamerica-east1 us-central1 us-east1 us-east4 us-east5 us-south1 us-west1 us-west3 us-west4'.split(' '),
};
export const gcpQuoteRegions = [...new Set(Object.values(gcpMachineRegions).flat())];

// Machine specifications and consumption options come from this reference.
export const gcpPurchaseOptionsUrl = 'https://docs.cloud.google.com/compute/docs/accelerator-optimized-machines';
export const gcpReservationModels = new Set(['gb200', 'gb300', 'vr200']);

type Component = readonly [name: string, unit: string, quantity: number];
interface Machine {
  series: keyof typeof gcpMachineRegions;
  instance: string;
  gpu: string;
  cards: number;
  spotOnly?: boolean;
  components: Component[];
}

function vm(family: string, cores: number, memory: number, accelerator: string, cards = 1, localSsdGiB = 0): Component[] {
  const parts: Component[] = [
    [family + ' Instance Core', 'h', cores],
    [family + ' Instance Ram', 'GiBy.h', memory],
    [accelerator, 'h', cards],
  ];
  if (localSsdGiB) {
    const disk = family === 'G4' ? 'G4 Instance Local SSD' : 'SSD backed Local Storage';
    // Google quotes these disks per GiB-month, using 730 hours per month.
    parts.push([disk, 'GiBy.mo', localSsdGiB / 730]);
  }
  return parts;
}

export const gcpMachines: Machine[] = [
  { series: 'N1+T4', instance: 'n1-standard-4+nvidia-tesla-t4', gpu: 't4', cards: 1,
    components: vm('N1 Predefined', 4, 15, 'Nvidia Tesla T4 GPU') },
  { series: 'N1+P4', instance: 'n1-standard-4+nvidia-tesla-p4', gpu: 'p4', cards: 1,
    components: vm('N1 Predefined', 4, 15, 'Nvidia Tesla P4 GPU') },
  { series: 'N1+V100', instance: 'n1-standard-4+nvidia-tesla-v100', gpu: 'v100-16gb', cards: 1,
    components: vm('N1 Predefined', 4, 15, 'Nvidia Tesla V100 GPU') },
  { series: 'G2', instance: 'g2-standard-4', gpu: 'l4', cards: 1,
    components: vm('G2', 4, 16, 'Nvidia L4 GPU') },
  { series: 'A2 Standard', instance: 'a2-highgpu-1g', gpu: 'a100-40gb', cards: 1,
    components: vm('A2', 12, 85, 'Nvidia Tesla A100 GPU') },
  { series: 'A2 Ultra', instance: 'a2-ultragpu-1g', gpu: 'a100-80gb', cards: 1,
    components: vm('A2', 12, 170, 'Nvidia Tesla A100 80GB GPU', 1, 375) },
  { series: 'A3 High', instance: 'a3-highgpu-8g', gpu: 'h100', cards: 8,
    components: vm('A3', 208, 1872, 'Nvidia H100 80GB GPU', 8, 6000) },
  { series: 'A3 Ultra', instance: 'a3-ultragpu-8g', gpu: 'h200', cards: 8, spotOnly: true,
    components: vm('A3Ultra', 224, 2952, 'H200 141GB GPU', 8, 12000) },
  // The A4 slice includes its share of CPU, memory and bundled local SSD.
  { series: 'A4', instance: 'a4-highgpu-8g', gpu: 'b200', cards: 8, spotOnly: true,
    components: [['A4 Nvidia B200 (1 gpu slice)', 'h', 8]] },
  { series: 'G4', instance: 'g4-standard-48', gpu: 'rtx-pro-6000', cards: 1,
    components: vm('G4', 48, 180, 'RTX 6000 96GB', 1, 1500) },
];
