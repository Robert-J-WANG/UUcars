// 对应后端 ReviewResponse
export interface Review {
  id: number;
  orderId: number;
  reviewerId: number;
  reviewerUsername: string;
  carTitle: string; // 这条评价对应的车（来自订单）
  rating: number;
  comment: string | null;
  createdAt: string;
}

// 对应后端 SellerRatingResponse
export interface SellerRating {
  sellerId: number;
  sellerUsername: string;
  memberSince: string; // 卖家的注册时间
  averageRating: number;
  totalReviews: number;
  reviews: Review[];
}

// 对应后端 CreateReviewRequest
export interface CreateReviewRequest {
  orderId: number;
  rating: number;
  comment?: string;
}
